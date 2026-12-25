/** Phones can leave a request to the browser's storage without any answer after a pause. */
export const STORAGE_WAIT_SECONDS = 8;

export class StorageSilentError extends Error {
  constructor() { super("The storage of this browser does not answer. Load the page again."); this.name = "StorageSilentError"; }
}

/** For opening and reading only. A write may still be done later, so nobody may be told that it failed. */
export function answered<T>(work: Promise<T>, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let seconds = 0, silent = false;
    const timer = setInterval(() => {
      // Seconds in the background do not count: nothing answers there.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (++seconds < STORAGE_WAIT_SECONDS) return;
      silent = true; clearInterval(timer); reject(new StorageSilentError());
    }, 1000);
    work.then(value => { clearInterval(timer); if (silent) late?.(value); else resolve(value); },
      error => { clearInterval(timer); reject(error); });
  });
}
