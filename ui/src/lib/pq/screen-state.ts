import type { Terminal } from "@xterm/xterm";

/**
 * Everything on a terminal's screen that input can depend on: each cell with its colours and attributes (some menus show the
 * chosen line only that way), the cursor's place, and the modes that decide how a key is written.
 * The size only if something stands at the edge, where more of it could be cut off. A notice below a terminal makes it smaller and
 * changes nothing in it. The screen itself is meant, not the part the person has scrolled to. Compare two with ===.
 */
export function screenState(term: Pick<Terminal, "buffer" | "modes" | "cols" | "rows">): string {
  const buffer = term.buffer.active, { modes } = term, lines: unknown[][] = [];
  let used = 0, wide = buffer.cursorX >= term.cols - 1;
  for (let y = 0; y < term.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y), cells: unknown[] = [];
    let end = 0;
    for (let x = 0; x < term.cols; x++) {
      const cell = line?.getCell(x), text = cell?.getChars() || " "; // a cell never written and one with a space look the same
      cells.push(cell ? [text, cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(),
        cell.isItalic(), cell.isDim(), cell.isUnderline(), cell.isBlink(), cell.isInverse(), cell.isInvisible(), cell.isStrikethrough(), cell.isOverline()] : null);
      if (cell && (text !== " " || !cell.isAttributeDefault())) end = x + (cell.getWidth() || 1);
    }
    wide ||= end >= term.cols - 1; // a cut-off line may leave one column empty, where a wide character does not fit
    if (end) used = y + 1;
    lines.push(cells.slice(0, end));
  }
  const tall = Math.max(used, buffer.cursorY + 1) >= term.rows;
  return JSON.stringify([wide && term.cols, tall && term.rows, buffer.type, buffer.cursorX, buffer.cursorY, modes.applicationCursorKeysMode, modes.applicationKeypadMode,
    modes.bracketedPasteMode, modes.insertMode, modes.originMode, modes.wraparoundMode, modes.mouseTrackingMode, modes.sendFocusMode, modes.reverseWraparoundMode, lines.slice(0, used)]);
}
