import type { ProcessRunner } from './claude-runner.js';
import { runMark, SCREEN_ENDED, SCREEN_REDRAWN, SCREEN_RESET } from './protocol/terminal-screen.js';
import type { SessionStore } from './session-store.js';
import type { TerminalManager } from './terminal-manager.js';
import { TerminalPump, type TerminalPumpDeps } from './terminal-pump.js';

/** Scrollback lines replayed to a viewer that attaches or asks for a resync. */
const ATTACH_SCROLLBACK_LINES = 20000;
/**
 * Cap for a published screen dump. Accounts for ~50% JSON-encoding inflation on
 * ANSI-heavy buffers (each \x1b expands 1 -> 6 bytes), keeping the on-wire
 * Centrifugo frame under websocket_message_size_limit.
 */
const MAX_SCREEN_DUMP_BYTES = 2_500_000;

/** A page can be brought up to date only between two control sequences: tried this often, this far apart. */
const CATCH_UP_TRIES = 20;
const CATCH_UP_RETRY_MS = 50;

export interface TerminalOutputDeps {
  store: TerminalPumpDeps['store'] & Pick<SessionStore, 'setPendingTerminalFlush'>;
  terminalManager: Pick<TerminalManager, 'write' | 'end' | 'has' | 'lastScreen' | 'forgetLast' | 'serialize' | 'whenParsed' | 'catchUp'>;
  runner: Pick<ProcessRunner, 'on' | 'stopAll' | 'hasEnded' | 'runOf' | 'redraws' | 'redraw'>;
  /** Fan-out to direct peers and, when remotely watched, Centrifugo. */
  router: {
    hasAttachedPeers(sessionId: string): boolean;
    publishTerminalData(sessionId: string, data: string): void;
    publishTerminalScreen(sessionId: string, screen: string): void;
  };
  watchRegistry: { hasWatchers(sessionId: string): boolean };
  lifecycle: Pick<TerminalPumpDeps, 'publishSessionUpdate' | 'publishHookEvent' | 'unregisterSession' | 'collectUsage' | 'onOutput' | 'onLifecycle'>;
}

export interface TerminalOutput {
  pump: TerminalPump;
  /** Screen for a direct/loopback peer that attaches; `deliver` joins it to the stream. */
  attachScreen(sessionId: string, deliver: (screen: string) => void): void;
  /** Output for one peer that missed a part of the stream: brings it to the screen of now without emptying its history. */
  catchUp(sessionId: string, deliver: (screen: string) => void): void;
  /** Full screen resync for every viewer of the session. */
  publishScreenDump(sessionId: string): void;
  /** Stop the runner's PTY clients and persist all output still in the pump. */
  stop(): Promise<void>;
}

/**
 * Wires the terminal output path: runner -> pump -> store + transports, the
 * watched/unwatched cadence, and every reader that needs output which is still
 * coalescing (screen snapshots, terminal.log readers, shutdown).
 */
export function createTerminalOutput(deps: TerminalOutputDeps): TerminalOutput {
  const { store, terminalManager, runner, router, watchRegistry } = deps;
  const pump = new TerminalPump({
    store,
    terminalManager,
    publishTerminalData: (sessionId, data) => router.publishTerminalData(sessionId, data),
    isWatched: (sessionId) => router.hasAttachedPeers(sessionId) || watchRegistry.hasWatchers(sessionId),
    ...deps.lifecycle,
  });
  pump.attach(runner);
  runner.on('starting', (sessionId: string) => terminalManager.forgetLast(sessionId));
  // terminal.log readers (screen/grep fallbacks, clear) see pending output too.
  store.setPendingTerminalFlush((sessionId) => pump.flush(sessionId));

  const named = (sessionId: string): string => { const run = runner.runOf(sessionId); return run ? runMark(run) : ''; };
  const marks = (sessionId: string): string => (runner.redraws(sessionId) ? SCREEN_RESET + SCREEN_REDRAWN : SCREEN_RESET) + (runner.hasEnded(sessionId) ? SCREEN_ENDED : '');
  /** Every screen gets it here, whichever way it goes. */
  const head = (sessionId: string): string => marks(sessionId) + named(sessionId);

  return {
    pump,

    attachScreen(sessionId, deliver) {
      pump.snapshot(sessionId, () => {
        const ended = runner.hasEnded(sessionId), screen = terminalManager.serialize(sessionId, ATTACH_SCROLLBACK_LINES);
        // A program that ended with an error has no emulator any more. While one runs, the screen of the one before would be wrong.
        deliver(head(sessionId) + (screen || (ended ? terminalManager.lastScreen(sessionId) : '')));
        runner.redraw(sessionId);
      });
    },

    catchUp(sessionId, deliver) {
      let left = CATCH_UP_TRIES;
      const cut = () => pump.snapshot(sessionId, () => {
        const screen = terminalManager.catchUp(sessionId);
        // The rest of the sequence comes at once. A program that stops inside one gets the screen with a reset.
        if (screen === null && --left > 0) setTimeout(cut, CATCH_UP_RETRY_MS).unref?.();
        else deliver(screen === null ? SCREEN_RESET + named(sessionId) + terminalManager.serialize(sessionId, 0) : screen && named(sessionId) + screen);
      });
      cut();
    },

    publishScreenDump(sessionId) {
      pump.snapshot(sessionId, () => {
        // Phase 1: viewport-only dump (~rows*cols bytes) for instant render.
        const viewportRaw = terminalManager.serialize(sessionId, 0);
        if (viewportRaw) {
          router.publishTerminalScreen(sessionId, head(sessionId) + viewportRaw);
          // Its output comes after this turn, so after phase 2 as well.
          runner.redraw(sessionId);
        }

        // Phase 2: full dump with scrollback. Client re-renders on top of phase 1.
        let scrollback = ATTACH_SCROLLBACK_LINES;
        let raw = terminalManager.serialize(sessionId, scrollback);
        while (raw && Buffer.byteLength(raw, 'utf8') > MAX_SCREEN_DUMP_BYTES && scrollback > 100) {
          scrollback = Math.floor(scrollback / 2);
          raw = terminalManager.serialize(sessionId, scrollback);
        }
        if (!raw) return;
        if (raw === viewportRaw) return;
        router.publishTerminalScreen(sessionId, head(sessionId) + raw);
      });
    },

    async stop() {
      runner.stopAll();
      await pump.drain();
    },
  };
}
