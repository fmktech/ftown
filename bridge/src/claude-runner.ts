import * as pty from 'node-pty';
import { constants } from 'node:os';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { IPty } from 'node-pty';

import { isTerminalSize } from './terminal-size.js';
import {
  TMUX_SOCKET_NAME,
  createTmuxSession,
  endRefusedStart,
  tmuxRefusal,
  hasTmuxSession,
  isTmuxAvailable,
  isTmuxProgramOver,
  killTmuxSession,
  readAndClearExitCode,
  takeTmuxEnd,
  tmuxNotRun,
  tmuxRunName,
  tmuxSessionName,
} from './tmux.js';
import { couldNotStart, folderRefusal, mayHaveStarted, NOT_SHOWN, StartFailed, startFaultOf } from './program-state.js';
import { FolderFault, lookAtFolder, lookAtFolderSync } from './project-folder.js';
import { runMark } from './protocol/terminal-screen.js';
import { shellEnvironment } from './update-options.js';
import { applyTerminalColorEnv } from './xterm-theme.js';
import { directShellCommand } from './direct-shell.js';

import type { SessionRuntime } from './types.js';

export interface ProcessRunnerEvents {
  /** A start was refused, and nobody can say whether its program runs, or no client stays attached to it. It has not ended: the session stays as it is. */
  outOfReach: [sessionId: string, words: string];
  ready: [sessionId: string];
  /** A program is about to be started, also when that fails later. */
  starting: [sessionId: string];
  data: [string, string];
  complete: [string];
  error: [string, Error];
}

interface RunOptions {
  workingDir?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  initialInput?: string;
  initialInputDelay?: number;
  submitSuffix?: string;
  hookPort?: number;
  hookToken?: string;
  parentSessionId?: string;
}

export interface ReattachOptions {
  workingDir?: string;
  cols?: number;
  rows?: number;
  parentSessionId?: string;
}

interface TmuxAttachParams {
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
  initialInput?: string;
  initialInputDelay?: number;
  submitSuffix?: string;
}

/** A session ID survives reruns; lifecycle intent belongs to one launch. */
interface ProcessGeneration {
  stopping: boolean;
  detachOnly: boolean;
  /** Its folder is being looked at. Nothing was started yet. */
  looking?: boolean;
  /** How many tmux clients in a row ended at once. */
  shortClients?: number;
  /** PTY removed from activeProcesses by its stop timeout but awaiting exit. */
  forcedStopProcess?: IPty;
}

/** So long, and so much, output of a program that is attached again waits for the name of its run. */
export const NAME_LIMIT_MS = 5000;
export const NAME_LIMIT_CHARS = 1024 * 1024;

/** A tmux client that ends sooner has not shown its program. The pauses before the next one; after the last nobody tries again. */
export const CLIENT_STAYS_MS = 1000;
export const CLIENT_PAUSES_MS = [0, 250, 500, 1000, 2000, 4000];

/** So long a program may take to start before nobody waits for it. */
export const START_MAX_MS = 60_000;

/**
 * A tmux client that goes leaves the second screen, on which it has drawn everything, and says why: "[exited]" or "[detached …]". While it
 * stays it never sends this sequence, because tmux keeps the second screen of a program to itself.
 */
const FAREWELL = '\x1b[?1049l';

/** Passes on what a tmux client writes, except its farewell and what follows. */
function untilFarewell(take: (data: string) => void): { take: (data: string) => void; farewell: () => string } {
  let held = '';
  return {
    take: data => {
      held += data;
      const at = held.indexOf(FAREWELL);
      let end = at;
      // The sequence can come in two parts.
      if (at < 0) for (end = Math.max(0, held.length - FAREWELL.length + 1); !FAREWELL.startsWith(held.slice(end)); end++);
      const now = held.slice(0, end); held = held.slice(end);
      if (now) take(now);
    },
    farewell: () => held,
  };
}

const endedBy = (status: number): string | undefined => Object.entries(constants.signals).find(([, signal]) => signal === status - 128)?.[0];

export class ProcessRunner extends EventEmitter<ProcessRunnerEvents> {
  private readonly activeProcesses: Map<string, IPty> = new Map();
  private readonly faulty = new WeakSet<IPty>();
  /** Per session the name of the last run of its program, and until its first output the name that this output has to carry. */
  private readonly runNames = new Map<string, string>();
  private readonly unnamed = new Map<string, string>();
  /** Sessions whose run tmux did not name; logged once for each. */
  private readonly nameless = new Set<string>();
  private readonly runtimes: Map<string, SessionRuntime> = new Map();
  /** stop/detach intent must not transfer to a later launch with the same ID. */
  private readonly generations = new Map<string, ProcessGeneration>();
  /** How often a terminal was started under a session's id; attaching again to the same one does not count. */
  private readonly starts = new Map<string, number>();
  /** Programs that are being started, and since when. */
  private readonly startsBegun = new Map<string, { at: number }>();
  /** Starts that have not come to `run` yet. Unlike those above without a time limit, as they may wait for their turn, and Stop does not end them. */
  private readonly announced = new Map<string, { at: number }>();
  /** A tmux generation can attach multiple clients; track each PTY's exit. */
  private readonly exitedProcesses = new WeakSet<IPty>();
  /** Last client-requested size, so tmux reattach does not snap back to creation-time size. */
  private readonly lastSizes: Map<string, { cols: number; rows: number }> = new Map();

  constructor(private readonly dependencies: {
    spawn?: typeof pty.spawn;
    createTmuxSession?: typeof createTmuxSession;
    endRefusedStart?: typeof endRefusedStart;
    tmuxRunName?: typeof tmuxRunName;
    isTmuxProgramOver?: typeof isTmuxProgramOver;
    lookAtFolder?: typeof lookAtFolder;
    lookAtFolderSync?: typeof lookAtFolderSync;
    takeTmuxEnd?: typeof takeTmuxEnd;
    now?: () => number;
    later?: (run: () => void, ms: number) => void;
  } = {}) {
    super();
  }

  getPreferredRuntime(): SessionRuntime {
    // Native Windows PTYs cannot attach to a Unix tmux server.
    if (process.platform === 'win32') return 'direct';
    return isTmuxAvailable() ? 'tmux' : 'direct';
  }

  getRuntime(sessionId: string): SessionRuntime | undefined {
    return this.runtimes.get(sessionId);
  }

  run(sessionId: string, command: string, options: RunOptions = {}): void {
    const cwd = options.workingDir ?? process.cwd();
    const cols = options.cols ?? 120;
    const rows = options.rows ?? 40;
    const env = this.buildEnv(sessionId, options);
    const generation: ProcessGeneration = { stopping: false, detachOnly: false };
    this.generations.set(sessionId, generation);
    this.starts.set(sessionId, this.startOf(sessionId) + 1);
    this.expectStart(sessionId);
    this.announced.delete(sessionId);
    this.activeProcesses.delete(sessionId);
    this.lastSizes.delete(sessionId);
    const run = randomUUID();
    this.runNames.set(sessionId, run);
    this.unnamed.set(sessionId, run);
    try { this.begin(sessionId, generation, command, env, cwd, cols, rows, options); } catch (error) {
      // Nothing was started, so nothing may look like it.
      if (!this.activeProcesses.has(sessionId)) { this.generations.delete(sessionId); this.runtimes.delete(sessionId); this.startsBegun.delete(sessionId); }
      throw error;
    }
  }

  private begin(sessionId: string, generation: ProcessGeneration, command: string, env: Record<string, string>, cwd: string, cols: number, rows: number, options: RunOptions): void {
    this.emit('starting', sessionId);

    console.log(`[ProcessRunner] Spawning command in ${cwd} (${this.getPreferredRuntime()}): ${command}`);

    if (this.getPreferredRuntime() === 'tmux') {
      // Register the generation before async creation so stop() can cancel it.
      this.runtimes.set(sessionId, 'tmux');
      void this.runTmux(sessionId, generation, command, env, {
        cwd,
        cols,
        rows,
        initialInput: options.initialInput,
        initialInputDelay: options.initialInputDelay,
        submitSuffix: options.submitSuffix,
      }, options.workingDir);
      return;
    }

    this.runDirect(sessionId, generation, command, env, cwd, cols, rows, options);
  }

  /** Attach to an existing tmux session without creating it (session resurrection). */
  reattach(sessionId: string, options: ReattachOptions = {}): boolean {
    if (this.activeProcesses.has(sessionId)) {
      return true;
    }
    if (!this.hasTmuxSession(sessionId)) {
      this.lastSizes.delete(sessionId);
      return false;
    }

    const env = this.buildEnv(sessionId, { parentSessionId: options.parentSessionId });
    const generation: ProcessGeneration = { stopping: false, detachOnly: false };
    this.generations.set(sessionId, generation);
    this.attachTmux(sessionId, generation, {
      env,
      cwd: options.workingDir ?? process.cwd(),
      cols: options.cols ?? 120,
      rows: options.rows ?? 40,
    }, true);
    return true;
  }

  hasTmuxSession(sessionId: string): boolean {
    return isTmuxAvailable() && hasTmuxSession(sessionId);
  }

  startOf(sessionId: string): number { return this.starts.get(sessionId) ?? 0; }

  write(sessionId: string, data: string): boolean {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) {
      return false;
    }
    return this.taken('input', sessionId, proc, () => proc.write(data));
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId) || !isTerminalSize(cols, rows)) return false;
    const proc = this.activeProcesses.get(sessionId);
    const generation = this.generations.get(sessionId);
    if (generation?.stopping || generation?.detachOnly) return false;
    if (!proc) {
      // A browser can fit its terminal before startup resurrection attaches a
      // client, or while tmux creation is pending. Keep its latest intent only
      // for a real session; arbitrary unknown IDs must not grow this map.
      if (generation || this.hasTmuxSession(sessionId)) this.lastSizes.set(sessionId, { cols, rows });
      else this.lastSizes.delete(sessionId);
      return false;
    }
    if (!this.taken('size', sessionId, proc, () => proc.resize(cols, rows))) return false;
    this.lastSizes.set(sessionId, { cols, rows });
    return true;
  }

  /** Whether tmux draws this session. It does so on request, and by itself for a client that is still starting. */
  redraws(sessionId: string): boolean {
    return this.runtimes.get(sessionId) === 'tmux';
  }

  /**
   * Has tmux send the whole terminal again, with cursor and mouse state. SIGWINCH goes to the bridge's own tmux client,
   * whose size stays the same, so the program inside notices nothing.
   */
  redraw(sessionId: string): void {
    if (this.redraws(sessionId)) this.activeProcesses.get(sessionId)?.kill('SIGWINCH');
  }

  stop(sessionId: string): boolean {
    this.startsBegun.delete(sessionId);
    const proc = this.activeProcesses.get(sessionId);
    const isTmux = this.runtimes.get(sessionId) === 'tmux';
    const generation = this.generations.get(sessionId);

    if (isTmux) {
      if (generation) generation.stopping = true;
      this.killTmuxSessionLogged(sessionId);
      // A folder that does not answer must not hold the agent.
      if (generation?.looking) { this.generations.delete(sessionId); this.runtimes.delete(sessionId); }
    }

    if (!proc) {
      this.lastSizes.delete(sessionId);
      // Orphaned tmux session with no attached client (e.g. failed reattach).
      if (!isTmux && isTmuxAvailable() && hasTmuxSession(sessionId)) {
        this.killTmuxSessionLogged(sessionId);
        return true;
      }
      return isTmux;
    }

    // Direct runtime: mark stopping so the PTY onExit emits nothing — like the
    // tmux path, the caller owns the final status, and emitting here races
    // remove_session's delete with a status save that recreates the record.
    if (generation) generation.stopping = true;

    proc.kill();

    setTimeout(() => {
      if (generation && !this.exitedProcesses.has(proc)) {
        if (this.generations.get(sessionId) === generation && this.activeProcesses.get(sessionId) === proc) {
          generation.forcedStopProcess = proc;
        }
        proc.kill('SIGKILL');
        if (this.generations.get(sessionId) === generation && this.activeProcesses.get(sessionId) === proc) {
          this.activeProcesses.delete(sessionId);
        }
      }
    }, 5000);

    return true;
  }

  stopAll(): void {
    this.lastSizes.clear();
    // Those that wait for their next tmux client have none now.
    for (const generation of this.generations.values()) if (generation.shortClients) generation.detachOnly = true;
    for (const [sessionId, proc] of this.activeProcesses) {
      if (this.runtimes.get(sessionId) === 'tmux') {
        // Detach only — the tmux session keeps running and survives bridge restarts.
        const generation = this.generations.get(sessionId);
        if (generation) generation.detachOnly = true;
        proc.kill();
      } else {
        this.stop(sessionId);
      }
    }
  }

  canDetachForUpdate(persistedTmuxIds: ReadonlySet<string>): boolean {
    for (const id of new Set([...this.generations.keys(), ...this.activeProcesses.keys()])) {
      if (!persistedTmuxIds.has(id) || this.runtimes.get(id) !== 'tmux' ||
          !this.activeProcesses.has(id) || this.generations.get(id)?.stopping !== false) return false;
    }
    return true;
  }

  /** The terminal throws between the end of its program and the notice of it: nobody has taken it then. Logged once for each program. */
  private taken(what: string, sessionId: string, proc: IPty, call: () => void): boolean {
    try { call(); return true; } catch (error) {
      if (!this.faulty.has(proc)) console.error(`[ProcessRunner] The terminal of ${sessionId} did not take ${what}: ${(error as NodeJS.ErrnoException).code ?? 'fault'}`);
      this.faulty.add(proc);
      return false;
    }
  }

  /** Undefined: not known, or not yet. */
  runOf(sessionId: string): string | undefined { return this.runNames.get(sessionId); }

  /** A page whose line stays learns of the new run with its first output. */
  private output(sessionId: string, data: string): void {
    const run = this.unnamed.get(sessionId);
    this.unnamed.delete(sessionId);
    this.emit('data', sessionId, run ? runMark(run) + data : data);
  }

  /**
   * Takes the output of a client that was attached to a program already there. It is kept until tmux has named the run, since the name must
   * stand before the first output: later it could land inside a control sequence. tmux is asked each time, as another process can have
   * started the program again.
   */
  private namedFirst(sessionId: string, current: () => boolean): { take: (data: string) => void; release: () => void } {
    let kept: string | undefined = '';
    const release = (): void => {
      clearTimeout(limit);
      const data = kept; kept = undefined;
      if (data && current()) this.output(sessionId, data);
    };
    const limit = setTimeout(release, NAME_LIMIT_MS); limit.unref?.();
    this.runNames.delete(sessionId); this.unnamed.delete(sessionId);
    void (this.dependencies.tmuxRunName ?? tmuxRunName)(sessionId, randomUUID()).then(run => {
      if (!current()) return;
      if (run) {
        this.runNames.set(sessionId, run); this.nameless.delete(sessionId);
        if (kept !== undefined) this.unnamed.set(sessionId, run);
      } else if (!this.nameless.has(sessionId)) {
        this.nameless.add(sessionId); console.error(`[ProcessRunner] tmux does not name the run of ${sessionId}`);
      }
      release();
    });
    return {
      take: data => {
        if (kept === undefined) { this.output(sessionId, data); return; }
        kept += data;
        if (kept.length > NAME_LIMIT_CHARS) release();
      },
      release,
    };
  }

  /** No program, and none is being started. */
  hasEnded(sessionId: string): boolean { return !this.activeProcesses.has(sessionId) && !this.generations.has(sessionId); }

  /** Of this runner's own knowledge: false only if it has no program for the session, starts none, and none is announced. */
  mayHaveProgram(sessionId: string): boolean { return !this.hasEnded(sessionId) || this.announced.has(sessionId); }

  isRunning(sessionId: string): boolean {
    return this.activeProcesses.has(sessionId);
  }

  /**
   * Its program is being started and is not attached yet: from `expectStart` or `run` until it is there, has failed or is stopped.
   * After START_MAX_MS a start that hangs counts as failed.
   */
  isStarting(sessionId: string): boolean {
    const start = this.startsBegun.get(sessionId);
    return start !== undefined && !this.activeProcesses.has(sessionId) && this.now() - start.at < START_MAX_MS;
  }

  /** Call it before the session is saved as running. The returned function ends it, for a start that never gets to `run`. */
  expectStart(sessionId: string): () => void {
    const start = { at: this.now() };
    this.startsBegun.set(sessionId, start); this.announced.set(sessionId, start);
    return () => { for (const starts of [this.startsBegun, this.announced]) if (starts.get(sessionId) === start) starts.delete(sessionId); };
  }

  private now(): number { return (this.dependencies.now ?? (() => performance.now()))(); }

  private killTmuxSessionLogged(sessionId: string): void {
    void killTmuxSession(sessionId).then((killed) => {
      if (!killed && hasTmuxSession(sessionId)) {
        console.error(`[ProcessRunner] Failed to kill tmux session for ${sessionId}`);
      }
    });
  }

  private buildEnv(sessionId: string, options: RunOptions): Record<string, string> {
    const env: Record<string, string> = {
      ...shellEnvironment(process.env) as Record<string, string>,
    };
    // Cursor IDE sets NO_COLOR=1 on the bridge process; do not pass that to PTY agents.
    delete env.NO_COLOR;
    delete env.FORCE_COLOR;

    if (options.hookPort) {
      env.FTOWN_HOOK_PORT = String(options.hookPort);
      env.FTOWN_SESSION_ID = sessionId;
    }

    if (options.hookToken) {
      env.FTOWN_HOOK_TOKEN = options.hookToken;
    }

    if (options.parentSessionId) {
      env.FTOWN_PARENT_SESSION_ID = options.parentSessionId;
    }

    if (options.env) {
      Object.assign(env, options.env);
    }

    applyTerminalColorEnv(env);
    return env;
  }

  private async runTmux(
    sessionId: string,
    generation: ProcessGeneration,
    command: string,
    env: Record<string, string>,
    params: Omit<TmuxAttachParams, 'env'>,
    folder: string | undefined,
  ): Promise<void> {
    try {
      if (folder) {
        generation.looking = true;
        await (this.dependencies.lookAtFolder ?? lookAtFolder)(folder);
        generation.looking = false;
        // Meanwhile it can have been stopped, or started once more.
        if (this.generations.get(sessionId) !== generation) return;
      }
      await (this.dependencies.createTmuxSession ?? createTmuxSession)({
        sessionId,
        command,
        cwd: params.cwd,
        cols: params.cols,
        rows: params.rows,
        run: this.runNames.get(sessionId),
        env,
      });
    } catch (err) {
      if (this.generations.get(sessionId) !== generation) return;
      const said = tmuxRefusal(err), gone = err instanceof FolderFault || tmuxNotRun(err) || await (this.dependencies.endRefusedStart ?? endRefusedStart)(sessionId).catch(() => false);
      if (this.generations.get(sessionId) !== generation) return;
      const wasStopping = generation.stopping;
      this.startsBegun.delete(sessionId);
      this.generations.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.lastSizes.delete(sessionId);
      console.error(`[ProcessRunner] ${err instanceof FolderFault ? 'Nothing started' : 'Failed to create tmux session'}: ${said}`);
      if (!wasStopping) {
        if (gone) this.emit('error', sessionId, new StartFailed(err instanceof FolderFault ? folderRefusal(err) : couldNotStart(said), startFaultOf(err)));
        else this.emit('outOfReach', sessionId, mayHaveStarted(said));
      }
      return;
    }

    // stop() may have arrived while the session was being created; honor it
    // instead of attaching. stop_session already persisted the final status.
    if (this.generations.get(sessionId) !== generation) return;
    if (generation.stopping) {
      this.generations.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.lastSizes.delete(sessionId);
      this.killTmuxSessionLogged(sessionId);
      return;
    }

    this.attachTmux(sessionId, generation, { ...params, env });
  }

  /** `found`: the program was there already, so tmux knows which run it is, and not this runner. */
  private attachTmux(sessionId: string, generation: ProcessGeneration, params: TmuxAttachParams, found = false): void {
    if (this.generations.get(sessionId) !== generation) return;
    // params holds creation-time cols/rows; prefer the latest client size.
    const size = this.lastSizes.get(sessionId);
    if (size) {
      params = { ...params, cols: size.cols, rows: size.rows };
    }

    const begun = this.now();
    let proc: IPty;
    try {
      proc = (this.dependencies.spawn ?? pty.spawn)(
        'tmux',
        ['-L', TMUX_SOCKET_NAME, 'attach-session', '-t', `=${tmuxSessionName(sessionId)}`],
        {
          name: 'xterm-256color',
          cols: params.cols,
          rows: params.rows,
          // The program has its own folder. The client needs none, and could not start in one that is gone.
          cwd: '/',
          env: params.env,
        },
      );
      console.log(`[ProcessRunner] Attached to tmux session ${tmuxSessionName(sessionId)}, client pid: ${proc.pid}`);
    } catch (err) {
      if (this.generations.get(sessionId) !== generation) return;
      this.startsBegun.delete(sessionId);
      this.generations.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.lastSizes.delete(sessionId);
      console.error(`[ProcessRunner] Failed to attach to tmux session:`, err);
      this.emit('error', sessionId, err instanceof Error ? err : new Error(String(err)));
      return;
    }

    this.activeProcesses.set(sessionId, proc);
    this.startsBegun.delete(sessionId);
    this.runtimes.set(sessionId, 'tmux');

    const current = (): boolean => this.generations.get(sessionId) === generation && this.activeProcesses.get(sessionId) === proc;
    const named = found ? this.namedFirst(sessionId, current) : undefined;
    const client = untilFarewell(data => { if (named) named.take(data); else this.output(sessionId, data); });
    let asked = false;
    proc.onData((data: string) => {
      if (!current()) return;
      client.take(data);
      if (asked) return;
      // It is attached now. If the program ended before that, tmux has told nobody, and this client would stay for ever.
      asked = true;
      void (this.dependencies.isTmuxProgramOver ?? isTmuxProgramOver)(sessionId).then(over => { if (over && current()) proc.kill(); });
    });

    proc.onExit(({ exitCode, signal }) => {
      const wasCurrent = current();
      const end = wasCurrent && !generation.detachOnly && !generation.stopping ? (this.dependencies.takeTmuxEnd ?? takeTmuxEnd)(sessionId) : undefined;
      named?.release();
      // The last words of the program take the place of the client's. The end is told after them.
      if (end) this.output(sessionId, FAREWELL + '\x1b[H\x1b[2J' + (end.screen ?? '[exited]\r\n'));
      else if (wasCurrent && client.farewell()) this.output(sessionId, client.farewell());
      this.exitedProcesses.add(proc);
      if (this.generations.get(sessionId) !== generation ||
        (this.activeProcesses.get(sessionId) !== proc &&
          !(generation.stopping && generation.forcedStopProcess === proc && !this.activeProcesses.has(sessionId)))) return;
      console.log(`[ProcessRunner] tmux attach client exited, code: ${exitCode}, signal: ${signal}`);
      this.activeProcesses.delete(sessionId);
      this.runtimes.delete(sessionId);

      if (generation.detachOnly) {
        this.generations.delete(sessionId);
        this.lastSizes.delete(sessionId);
        return;
      }

      if (generation.stopping) {
        this.generations.delete(sessionId);
        // stop() initiated this exit; stop_session persists the final status,
        // so emit nothing (kill-session makes the trap record a bogus code).
        readAndClearExitCode(sessionId);
        this.lastSizes.delete(sessionId);
        return;
      }

      if (!end && this.hasTmuxSession(sessionId)) {
        // Client detached but the command is still running — reattach to keep streaming.
        this.attachAgain(sessionId, generation, { ...params, initialInput: undefined }, this.now() - begun < CLIENT_STAYS_MS);
        return;
      }

      this.lastSizes.delete(sessionId);
      this.generations.delete(sessionId);

      // The attach client's exit code is unrelated to the command's; the real
      // code is written to a temp file by the command wrapper inside tmux.
      const written = readAndClearExitCode(sessionId), realCode = written ?? end?.status;
      const signalled = written === undefined && end ? endedBy(end.status) : undefined;
      if (signalled) {
        this.emit('error', sessionId, new Error(`Process ended by ${signalled}`));
      } else if (realCode === undefined) {
        // No trap file: the session was destroyed without the wrapper's EXIT
        // trap running (SIGKILL, OOM, tmux server killed).
        this.emit('error', sessionId, new Error('tmux session ended without recording an exit code'));
      } else if (realCode === 0) {
        this.emit('complete', sessionId);
      } else {
        this.emit('error', sessionId, new Error(`Process exited with code ${realCode}`));
      }
    });

    this.emit('ready', sessionId);
    this.scheduleInitialInput(sessionId, proc, params.initialInput, params.initialInputDelay, params.submitSuffix);
  }

  private attachAgain(sessionId: string, generation: ProcessGeneration, params: TmuxAttachParams, short: boolean): void {
    const before = generation.shortClients ?? 0, pause = short ? CLIENT_PAUSES_MS[before] : 0;
    generation.shortClients = short ? before + 1 : 0;
    if (!pause) {
      if (pause === 0) { this.attachTmux(sessionId, generation, params, true); return; }
      this.generations.delete(sessionId);
      this.lastSizes.delete(sessionId);
      console.error(`[ProcessRunner] No tmux client stays attached to ${sessionId}`);
      this.emit('outOfReach', sessionId, NOT_SHOWN);
      return;
    }
    // Stop has to find it meanwhile.
    this.runtimes.set(sessionId, 'tmux');
    (this.dependencies.later ?? ((run, ms) => { setTimeout(run, ms).unref(); }))(() => {
      if (this.generations.get(sessionId) !== generation) return;
      if (!generation.stopping && !generation.detachOnly) { this.attachTmux(sessionId, generation, params, true); return; }
      this.generations.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.lastSizes.delete(sessionId);
    }, pause);
  }

  private runDirect(
    sessionId: string,
    generation: ProcessGeneration,
    command: string,
    env: Record<string, string>,
    cwd: string,
    cols: number,
    rows: number,
    options: RunOptions,
  ): void {
    let proc: IPty;
    try {
      if (options.workingDir) (this.dependencies.lookAtFolderSync ?? lookAtFolderSync)(cwd);
      const shell = directShellCommand(command);
      proc = (this.dependencies.spawn ?? pty.spawn)(shell.file, shell.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
      });
      console.log(`[ProcessRunner] Process spawned, pid: ${proc.pid}`);
    } catch (err) {
      if (this.generations.get(sessionId) !== generation) return;
      this.startsBegun.delete(sessionId);
      this.generations.delete(sessionId);
      this.runtimes.delete(sessionId);
      console.error(`[ProcessRunner] Failed to spawn process:`, err);
      this.emit('error', sessionId, new StartFailed(err instanceof FolderFault ? folderRefusal(err) : couldNotStart(err instanceof Error ? err.message : String(err)), startFaultOf(err)));
      return;
    }

    this.activeProcesses.set(sessionId, proc);
    this.startsBegun.delete(sessionId);
    this.runtimes.set(sessionId, 'direct');

    proc.onData((data: string) => {
      if (this.generations.get(sessionId) === generation && this.activeProcesses.get(sessionId) === proc) this.output(sessionId, data);
    });

    proc.onExit(({ exitCode, signal }) => {
      this.exitedProcesses.add(proc);
      if (this.generations.get(sessionId) !== generation ||
        (this.activeProcesses.get(sessionId) !== proc &&
          !(generation.stopping && generation.forcedStopProcess === proc && !this.activeProcesses.has(sessionId)))) return;
      console.log(`[ProcessRunner] Process exited, code: ${exitCode}, signal: ${signal}`);
      this.activeProcesses.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.lastSizes.delete(sessionId);
      this.generations.delete(sessionId);
      if (generation.stopping) {
        // stop() initiated this exit; the caller persists the final status.
        return;
      }
      if (exitCode === 0) {
        this.emit('complete', sessionId);
      } else if (exitCode === null || exitCode === undefined) {
        this.emit('error', sessionId, new Error('process ended without an exit code'));
      } else {
        this.emit('error', sessionId, new Error(`Process exited with code ${exitCode}`));
      }
    });

    this.emit('ready', sessionId);
    this.scheduleInitialInput(sessionId, proc, options.initialInput, options.initialInputDelay, options.submitSuffix);
  }

  private scheduleInitialInput(
    sessionId: string,
    proc: IPty,
    initialInput: string | undefined,
    initialInputDelay: number | undefined,
    submitSuffix: string | undefined,
  ): void {
    if (!initialInput) {
      return;
    }
    const delay = initialInputDelay ?? 2000;
    setTimeout(() => {
      if (this.activeProcesses.get(sessionId) === proc) {
        console.log(`[ProcessRunner] Sending initial input to session ${sessionId}`);
        this.write(sessionId, initialInput);
        // Submit separately after the paste settles: composer TUIs (Claude/Cursor) treat a
        // trailing CR inside a bracketed paste of multi-line text as a newline, not a submit.
        setTimeout(() => {
          if (this.activeProcesses.get(sessionId) === proc) {
            this.write(sessionId, submitSuffix ?? '\r');
          }
        }, 600);
      }
    }, delay);
  }
}
