/** Next hands over the address without this ending, which all its files have on the hosted page. The saved page knows them only with it. */
const ending = process.env.NEXT_DEPLOYMENT_ID ? `?dpl=${process.env.NEXT_DEPLOYMENT_ID}` : "";

/**
 * Styles that a part loaded later brings with it must not stop the page while they are on their way over a line that hangs.
 * Next draws their <link> through React, and React then holds back every change of the whole page. An ordinary <link> of webpack stops
 * less, but in WebKit a field that is made meanwhile, such as that of a terminal, gets no focus and no letters.
 * So Next's function is replaced for the time of the import: the file comes in a <link> for a medium that is not this one, which holds up
 * nothing, and counts for the page once it is there. webpack is told at once that all is well, because it cannot be told of a failure
 * here; this loader waits for the file and fails without it, and its next call asks for it again.
 * scripts/page-weight.mjs is red if a part brings styles and its loader does not use this, or if Next asks for another name.
 */
export function withStyles<T>(load: () => Promise<T>): () => Promise<T> {
  const files = new Map<string, Promise<void> | null>();
  const bring = (href: string) => {
    const file = files.get(href) ?? new Promise<void>((resolve, reject) => {
      const link = document.createElement("link");
      link.rel = "stylesheet"; link.media = "print"; link.fetchPriority = "high"; link.href = href + ending;
      link.onload = () => { link.media = "all"; resolve(); };
      link.onerror = () => { link.remove(); files.set(href, null); reject(new Error("A style file did not arrive.")); };
      document.head.append(link);
    });
    files.set(href, file);
    return file;
  };
  return async () => {
    const next = globalThis as { _N_E_STYLE_LOAD?: (href: string) => Promise<void> };
    // webpack asks for the styles while import() is called, not later, and only the first time.
    next._N_E_STYLE_LOAD = href => { bring(href).catch(() => {}); return Promise.resolve(); };
    const part = load();
    const [loaded] = await Promise.all([part, ...[...files.keys()].map(bring)]);
    return loaded;
  };
}
