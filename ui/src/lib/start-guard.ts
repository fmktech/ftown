/**
 * Runs inside the page itself, before and without any other file, so that a phone never keeps an empty dark page.
 *
 * - A script of the page did not arrive: one reload by itself, then a sentence and "Reload".
 * - The scripts are only slow: a sentence and "Reload", while loading goes on.
 * - The app crashed: a sentence and "Reload".
 *
 * It also keeps a small note on this device about the last starts: when, how far, which kind of error. No text of an
 * error, no names, no addresses. Nothing sends it anywhere; the user can copy it.
 *
 * To read it: `step` is how far a start came. `away` later than `back`, or without it: the page never came back from the
 * background. `back` later than `away`: it came back and was left while in front. `drawn: false`: the browser did not
 * draw the page after the start, or after it came back. `drawn: true` only says that frames ran, not that something was
 * to be seen: the screen can still have been dark.
 */
export type StartStep = "page" | "app" | "storage" | "computers" | "dashboard";
export type StartProblem = "slow" | "failed" | "storage" | "crashed";
export interface StartGuard {
  /** How far this start came. */
  step(step: StartStep): void;
  /** The app is on the screen: takes the sentence away. */
  started(): void;
  /** The app itself failed. A file that did not arrive is worth one reload. */
  crashed(error: unknown): void;
  /** Notes an error, only its kind and its place in our own files. */
  note(kind: string, error?: unknown): void;
  /** Reloads by itself if it did not in the last ten minutes, and otherwise shows the sentence. */
  recover(problem?: StartProblem): void;
  show(problem: StartProblem): void;
  hide(): void;
  /** Resolves to false when the server cannot be reached and the page stays. */
  reload(): Promise<boolean>;
  details(): string;
}
declare global { interface Window { __ftownStart?: StartGuard } }

export const startGuard = (): StartGuard | undefined => typeof window === "undefined" ? undefined : window.__ftownStart;

export const START_NOTE_KEY = "ftown.start.note.v1";
export const START_RELOADED_KEY = "ftown.start.reloaded.v1";
export const START_SLOW_SECONDS = 10;
export const START_RELOAD_PAUSE_MS = 10 * 60_000;

/** Plain JavaScript in a string: no build step may add a helper that lives in another file. */
export const startGuardScript = (build: string) => `(() => {
  if (window.__ftownStart) return;
  const NOTE = ${JSON.stringify(START_NOTE_KEY)}, RELOADED = ${JSON.stringify(START_RELOADED_KEY)};
  const WORDS = {
    slow: ['ftown is still loading', 'The connection seems slow. You can wait, or load the page again.'],
    failed: ['ftown could not be opened', 'A part of the app did not arrive. Check the connection, then load the page again.'],
    storage: ['ftown could not be opened', 'The storage of this browser does not answer. Load the page again. If that does not help, close ftown completely and open it again.'],
    crashed: ['ftown has stopped', 'Something went wrong in the app. Your sessions keep running on your computers.'],
  };
  const id = Math.random().toString(36).slice(2);
  const time = () => new Date().toISOString();
  let standalone = false;
  try { standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches; } catch {}
  const mine = { id, at: time(), build: ${JSON.stringify(build)}, app: standalone ? 'installed' : 'browser',
    saved: !!(navigator.serviceWorker && navigator.serviceWorker.controller), step: 'page', drawn: false, errors: [] };
  const read = () => { try { const list = JSON.parse(localStorage.getItem(NOTE)); return Array.isArray(list) ? list : []; } catch { return []; } };
  const write = () => { try { localStorage.setItem(NOTE, JSON.stringify([mine, ...read().filter(item => item && item.id !== id)].slice(0, 5))); } catch {} };
  const note = (kind, error) => {
    const name = error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : '';
    const from = error && typeof error.stack === 'string' ? error.stack : '';
    const places = (from.match(/\\/_next\\/static\\/[\\w./%()-]+?\\.js(?::\\d+){0,2}/g) || []).slice(0, 3);
    const errors = [...mine.errors, { at: time(), kind, name, places }];
    // Rejected promises are the least telling, and the first error often leads to the others.
    if (errors.length > 3) { const promise = errors.findIndex(item => item.kind === 'promise'); errors.splice(promise < 0 ? 1 : promise, 1); }
    mine.errors = errors;
    write();
  };
  const details = () => JSON.stringify(read().map(({ id, ...item }) => item), null, 1);

  let seconds = 0, live = false, failing = false, stopped = false, box = null, actions = new Map();
  // While React waits for a file it stops every click at the document. The window comes before that.
  addEventListener('click', event => {
    const action = box && actions.get(event.target);
    if (action) { event.stopPropagation(); action(); }
  }, true);
  const hide = () => { if (box) box.remove(); box = null; };
  const element = (tag, css, text) => { const node = document.createElement(tag); node.style.cssText = css; if (text) node.textContent = text; return node; };
  const BUTTON = 'min-height:44px;padding:0 20px;border-radius:8px;font:inherit;cursor:pointer;';
  const show = problem => {
    hide();
    box = element('div', 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;overflow:auto;' +
      'padding:max(24px,env(safe-area-inset-top)) 24px max(24px,env(safe-area-inset-bottom));box-sizing:border-box;' +
      'background:var(--bg-void,#0a0a0d);color:var(--text-primary,#e8e8f0);font:16px/1.5 system-ui,-apple-system,sans-serif;');
    box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', WORDS[problem][0]); box.id = 'ftown-start-problem';
    const card = element('div', 'width:100%;max-width:400px;');
    const status = element('p', 'margin:12px 0 0;color:var(--status-pending,#ffaa00);'); status.setAttribute('role', 'status');
    const again = element('button', BUTTON + 'border:0;background:var(--accent,#00ff88);color:var(--on-accent,#000);font-weight:600;', 'Reload');
    actions = new Map([[again, async () => {
      again.disabled = true; status.textContent = 'Checking the connection…';
      if (!await reload()) { again.disabled = false; status.textContent = 'No connection. Check the network, then try again.'; }
    }]]);
    const copy = element('button', BUTTON + 'border:1px solid var(--border-strong,rgba(255,255,255,.16));background:none;color:inherit;margin-left:12px;', 'Copy details');
    const text = element('pre', 'margin:12px 0 0;max-height:35vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;color:var(--text-muted,#aaaac0);-webkit-user-select:text;user-select:text;');
    actions.set(copy, () => {
      text.textContent = details();
      const failed = () => { status.textContent = 'Could not copy. Select the text below.'; };
      try { navigator.clipboard.writeText(text.textContent).then(() => { status.textContent = 'Copied. The details stay on this device until you paste them.'; }, failed); } catch { failed(); }
    });
    card.append(element('h1', 'margin:0 0 8px;font-size:20px;font-weight:600;line-height:1.3;', WORDS[problem][0]), element('p', 'margin:0 0 20px;', WORDS[problem][1]), again, copy, status, text);
    box.append(card);
    // Half a page may have no body yet.
    document.documentElement.append(box);
    // Someone may already type in a page that is only slow.
    if (problem !== 'slow') again.focus();
  };
  // A page that cannot be fetched again would leave a Home Screen app with nothing at all.
  const reachable = async () => {
    if (navigator.serviceWorker && navigator.serviceWorker.controller) return true;
    try { await fetch('/api/version', { cache: 'no-store', signal: AbortSignal.timeout(8000) }); return true; } catch { return false; }
  };
  const reload = async () => { if (!await reachable()) return false; location.reload(); return true; };
  // A missing file reports itself and also stops the app: one of the two is enough.
  let recovering = false;
  // The file came at a second try while this waited: the app is there, and something may be typed in it.
  const arrived = problem => problem === 'failed' && live && !stopped;
  const recover = async (problem = 'failed') => {
    if (recovering) return;
    recovering = true;
    if (document.visibilityState === 'hidden') { document.addEventListener('visibilitychange', () => { recovering = false; recover(problem); }, { once: true }); return; }
    if (arrived(problem)) { recovering = false; return; }
    let allowed = false;
    try {
      const last = Number(sessionStorage.getItem(RELOADED)), now = Date.now();
      allowed = !(last > now - ${START_RELOAD_PAUSE_MS} && last <= now);
      if (allowed && await reachable() && !arrived(problem)) { sessionStorage.setItem(RELOADED, String(now)); location.reload(); return; }
    } catch {}
    recovering = false;
    if (!arrived(problem)) show(problem);
  };
  window.__ftownStart = {
    crashed(error) {
      stopped = true;
      note('crash', error);
      if (error && error.name === 'ChunkLoadError') recover(); else show('crashed');
    },
    details, hide, note, recover, reload, show,
    step(step) { if (mine.step !== step) { mine.step = step; write(); } },
    started() {
      // The error page also is a page that started.
      if (live || stopped) return;
      live = true; clearInterval(timer);
      if (mine.step === 'page') mine.step = 'app';
      write(); hide();
    },
  };
  // Only seconds that someone looks at the page. A page that slept is not slow.
  const timer = setInterval(() => {
    if (live || failing || stopped || document.visibilityState === 'hidden') return;
    if (++seconds === ${START_SLOW_SECONDS}) { note('slow'); show('slow'); }
  }, 1000);
  addEventListener('error', event => {
    const from = event.target;
    if (from instanceof HTMLScriptElement) {
      if (live || stopped || !from.src.includes('/_next/static/')) return;
      note('file', { stack: new URL(from.src).pathname });
      if (!failing) { failing = true; recover(); }
    } else if (!(from instanceof Element)) note('error', event.error);
  }, true);
  addEventListener('unhandledrejection', event => note('promise', event.reason));
  // The second frame begins only when the first one is done.
  let turn = 0;
  const drawing = () => {
    const now = ++turn;
    mine.drawn = false; write();
    requestAnimationFrame(() => requestAnimationFrame(() => { if (now === turn) { mine.drawn = true; write(); } }));
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { mine.away = time(); write(); }
    else { mine.back = time(); drawing(); }
  });
  drawing();
})();`;
