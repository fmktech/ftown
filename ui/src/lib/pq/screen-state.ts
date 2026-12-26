import type { Terminal } from "@xterm/xterm";

/**
 * Everything on a terminal's screen that input can depend on: each cell with its colours and attributes (some menus show the
 * chosen line only that way), the cursor's place, the size, and the modes that decide how a key is written.
 * The screen itself is meant, not the part the person has scrolled to. Compare two with ===.
 */
export function screenState(term: Pick<Terminal, "buffer" | "modes" | "cols" | "rows">): string {
  const buffer = term.buffer.active, { modes } = term;
  const parts: unknown[] = [term.cols, term.rows, buffer.type, buffer.cursorX, buffer.cursorY, modes.applicationCursorKeysMode, modes.applicationKeypadMode,
    modes.bracketedPasteMode, modes.insertMode, modes.originMode, modes.wraparoundMode, modes.mouseTrackingMode, modes.sendFocusMode, modes.reverseWraparoundMode];
  for (let y = 0; y < term.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y);
    for (let x = 0; x < term.cols; x++) {
      const cell = line?.getCell(x);
      // A cell never written and one with a space look the same.
      parts.push(cell ? [cell.getChars() || " ", cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(),
        cell.isItalic(), cell.isDim(), cell.isUnderline(), cell.isBlink(), cell.isInverse(), cell.isInvisible(), cell.isStrikethrough(), cell.isOverline()] : null);
    }
  }
  return JSON.stringify(parts);
}
