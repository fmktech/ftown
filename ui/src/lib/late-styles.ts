/**
 * Styles that a part loaded later brings with it. Next draws their <link> through React, and React then holds back every change of the
 * whole page until the file is there: on a line that hangs the page stood still, without its list and without its terminal. Here the file
 * comes beside the page, and only the part that needs it waits. Each loader calls this before its import; scripts/page-weight.mjs is red
 * if one brings styles and does not. Without Next's function webpack does the same by itself.
 */
export function stylesBesideThePage(): void {
  if (typeof document === "undefined") return;
  (globalThis as { _N_E_STYLE_LOAD?: (href: string) => Promise<void> })._N_E_STYLE_LOAD = href => new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    // For a medium that is not this one no browser waits with drawing, or with scripts.
    link.media = "print";
    link.onload = () => { link.media = "all"; resolve(); };
    link.onerror = () => { link.remove(); reject(new Error("A style file did not arrive.")); };
    link.href = href;
    document.head.append(link);
  });
}
