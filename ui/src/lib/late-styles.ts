/**
 * Styles that a part loaded later brings with it. Next draws their <link> through React, and React then holds back every change of the
 * whole page until the file is there: on a line that hangs the page stood still, without its list and without its terminal. Without Next's
 * function webpack puts its own <link> into the page: only the part that needs the file waits, a missing file fails its import, and the
 * next try asks again. Each loader calls this before its import; scripts/page-weight.mjs is red if one brings styles and does not.
 */
export function stylesBesideThePage(): void {
  (globalThis as { _N_E_STYLE_LOAD?: unknown })._N_E_STYLE_LOAD = undefined;
}
