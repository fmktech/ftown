import type { IDisposable, Terminal } from "@xterm/xterm";

/** The computer leaves an empty line where output is missing. The words are drawn over it, so they never count as output or get copied. */
export function noteSkippedOutput(term: Terminal): IDisposable {
  return term.parser.registerOscHandler(7717, data => {
    if (data !== "skipped") return false;
    const marker = term.registerMarker(-1), note = marker && term.registerDecoration({ marker, width: term.cols });
    note?.onRender(element => {
      element.textContent = "Earlier output was skipped on this slow connection";
      Object.assign(element.style, { color: "var(--text-muted)", overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", pointerEvents: "none", fontSize: "12px" });
    });
    return true;
  });
}
