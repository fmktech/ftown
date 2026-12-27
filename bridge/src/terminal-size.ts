const MAX_COLUMNS = 1000, MAX_ROWS = 1000;

/** Whether a terminal can have this size. Everything that sets one asks here first. */
export function isTerminalSize(cols: number, rows: number): boolean {
  return Number.isSafeInteger(cols) && Number.isSafeInteger(rows) && cols >= 1 && rows >= 1 && cols <= MAX_COLUMNS && rows <= MAX_ROWS;
}
