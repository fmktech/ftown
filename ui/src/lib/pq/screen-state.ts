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

/** A cell nothing was drawn in, as `screenState` tells it: at the end of a line it is left out. */
const BLANK = [" ", 1, 0, -1, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const parse = (state: string) => {
  const at = state.indexOf("\n");
  if (state[at + 1] !== "[") return null; // not from `screenState`
  const [wide, tall, buffer, x, y, ...rest] = JSON.parse(state.slice(at + 1)) as [number | false, number | false, string, number, number, ...unknown[]];
  return { x, y, wide, lines: rest.pop() as unknown[][][], same: JSON.stringify([state.slice(0, at), wide, tall, buffer, y, rest]) };
};

/**
 * How many of these letters, from the first on, are all that `now` has more than `seen`: put where the cursor was, into cells that
 * empty, in the colours of what stands left of them, and the cursor moved past them and not to the edge. 0: anything else is different too. Both as `screenState` tells them, behind a line that names the run of the terminal.
 */
export function lettersAdded(seen: string, now: string, letters: readonly string[]): number {
  const before = parse(seen), after = parse(now), added = before && after ? after.x - before.x : 0;
  if (!before || !after || added < 1 || before.same !== after.same || (after.wide !== false && after.x >= after.wide - 1)) return 0;
  for (let y = 0; y < Math.max(before.lines.length, after.lines.length); y++) {
    if (y !== before.y && JSON.stringify(before.lines[y] ?? []) !== JSON.stringify(after.lines[y] ?? [])) return 0;
  }
  const old = before.lines[before.y] ?? [], line = after.lines[after.y] ?? [];
  const cell = (cells: unknown[][], x: number) => cells[x] ?? BLANK, [, , ...look] = cell(old, before.x - 1);
  for (let x = 0; x < Math.max(old.length, line.length, after.x); x++) {
    const added = x >= before.x && x < after.x, wanted = added ? [letters[x - before.x], 1, ...look] : cell(old, x);
    if (added && cell(old, x)[0] !== " ") return 0;
    if (JSON.stringify(cell(line, x)) !== JSON.stringify(wanted)) return 0;
  }
  return added;
}
