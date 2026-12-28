/** Less than this is no zoom: browsers round. */
const ZOOMED = 1.01;

/**
 * Lets the page fill what is seen of it while a phone's keyboard is open. Safari does not make the page smaller then: it moves it up behind
 * the keyboard until the focused field is seen, and only `visualViewport` knows by how much.
 */
export function followVisibleArea(seen: VisualViewport, root: HTMLElement, resized: () => void): () => void {
  let height = seen.height * seen.scale;
  const follow = () => {
    const zoomed = seen.scale > ZOOMED, now = seen.height * seen.scale;
    // An enlarged page is moved by the fingers and must not follow them.
    Object.assign(root.style, { position: "relative", top: `${zoomed ? 0 : Math.max(0, seen.pageTop)}px`, height: `${now}px` });
    if (now === height) return;
    height = now;
    resized();
  };
  seen.addEventListener("resize", follow);
  seen.addEventListener("scroll", follow);
  return () => { seen.removeEventListener("resize", follow); seen.removeEventListener("scroll", follow); };
}
