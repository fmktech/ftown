import { saveLoadedFiles } from "./workspace-offline";

/** A part of the page that loads after the first terminal. Asked for once. After a failure the next call asks again. */
export function loadedLater<T>(files: () => Promise<T>): { load: () => Promise<T>; here: () => T | undefined } {
  let loading: Promise<T> | undefined, here: T | undefined;
  return {
    load: () => loading ??= files().then(file => {
      here = file;
      void saveLoadedFiles().catch(() => {}); // Without it only the saved page misses them.
      return file;
    }, error => { loading = undefined; throw error; }),
    here: () => here,
  };
}
