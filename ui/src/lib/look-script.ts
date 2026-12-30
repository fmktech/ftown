/**
 * In the head of the page, before anything is drawn: a browser in which every known account starts with today's page is dark from the first frame on.
 * Plain JavaScript in a string, as the start guard: nothing here may lean on another file. It says the same as `onlyClassic`; look.test.ts compares them.
 */
export const lookScript = (build: string) => `(() => {
  try {
    const PREFIX = 'ftown:map2:', keys = Object.keys(localStorage).filter(key => key.startsWith(PREFIX));
    const words = new Set(keys.map(key => PREFIX + key.slice(PREFIX.length).replace(/:[a-z-]+$/, '')));
    const classic = word => {
      const said = localStorage.getItem(word);
      return said === 'false' || said === ${JSON.stringify(`failed:${build}`)} || said === null;
    };
    if (words.size && [...words].every(classic)) document.documentElement.dataset.look = 'dark';
  } catch {}
})();`;
