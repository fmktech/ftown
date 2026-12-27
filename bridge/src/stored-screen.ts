import type { IBufferCell, Terminal } from '@xterm/headless';
import type { SerializeAddon } from '@xterm/addon-serialize';

/** How the serializer begins the second screen, the one of full-screen programs. */
const SECOND_SCREEN = '\x1b[?1049h\x1b[H';

/** xterm's own mark for the 16 colours of the theme. Colours 0 to 15 of the 256 are kept apart from them. */
const THEME_COLOR = 0x1000000;

function color(of: IBufferCell, ground: 'Fg' | 'Bg'): string {
  const front = ground === 'Fg', value = front ? of.getFgColor() : of.getBgColor(), base = front ? 30 : 40;
  if (front ? of.isFgDefault() : of.isBgDefault()) return '';
  if (front ? of.isFgRGB() : of.isBgRGB()) return `;${base + 8};2;${value >>> 16 & 255};${value >>> 8 & 255};${value & 255}`;
  if ((front ? of.getFgColorMode() : of.getBgColorMode()) !== THEME_COLOR) return `;${base + 8};5;${value}`;
  return `;${value & 8 ? base + 60 + (value & 7) : base + value}`;
}

/** Sets exactly the colours and style of `of`. */
function style(of: IBufferCell): string {
  const flags = [of.isBold(), of.isDim(), of.isItalic(), of.isUnderline(), of.isBlink(), of.isInverse(), of.isInvisible(), of.isStrikethrough(), of.isOverline()];
  return `\x1b[0${flags.map((on, i) => on ? `;${[1, 2, 3, 4, 5, 7, 8, 9, 53][i]}` : '').join('')}${color(of, 'Fg')}${color(of, 'Bg')}m`;
}

/** The serializer ends with the last text and leaves out empty rows below it, also when they have a background colour. */
function paintedRows(terminal: Terminal): string {
  const buffer = terminal.buffer.active, rows: string[] = [];
  for (let y = terminal.rows - 1; y >= 0; y--) {
    const line = buffer.getLine(buffer.baseY + y);
    if (!line) break;
    let row = '', from = 0, last = '';
    const end = (x: number) => { if (last) row += `\x1b[${y + 1};${from + 1}H\x1b[0${last}m\x1b[${x - from}X`; };
    let empty = true;
    for (let x = 0; empty && x < terminal.cols; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      empty = cell.getChars() === '';
      const background = color(cell, 'Bg');
      if (background !== last) { end(x); from = x; last = background; }
    }
    if (!empty) break;
    end(terminal.cols);
    if (row) rows.push(row);
  }
  return rows.length ? `\x1b7${rows.join('')}\x1b8` : '';
}

/**
 * The serializer moves the cursor in steps, and is one column off below a full row. So the column is said once more
 * (not the row: a viewer that got no empty rows can have scrolled less).
 * After a full row the cursor waits behind the last column, and the next letter goes to the next row. The serializer can only put
 * it ON the last column, where the next letter would replace the last one. Writing that letter again brings the waiting back.
 */
function cursorColumn(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  if (buffer.cursorX < terminal.cols) return `\x1b[${buffer.cursorX + 1}G`;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  let x = terminal.cols - 1, cell = line?.getCell(x);
  if (cell?.getWidth() === 0) cell = line?.getCell(--x);
  if (!cell) return '';
  // As the serializer does: xterm offers no other way to the style that the next output gets.
  const next = (terminal as unknown as { _core: { _inputHandler: { _curAttrData: IBufferCell } } })._core._inputHandler._curAttrData;
  return `\x1b[${x + 1}G${style(cell)}${cell.getChars() || ' '}${style(next)}`;
}

/**
 * When the terminal gets narrower, xterm keeps the longer lines of a full-screen program. The serializer takes their old length for
 * the screen's width, and leaves its filling ("-----") in the picture. xterm offers no other way to shorten them.
 */
export function cutLongLines(terminal: Terminal): void {
  type Line = { length: number; getWidth(x: number): number; resize(cols: number, fill: unknown): void; setCell(x: number, cell: unknown): void };
  type Core = { buffers?: { alt?: { lines?: { length: number; get(y: number): Line | undefined }; getNullCell(): unknown } } };
  const alt = (terminal as unknown as { _core?: Core })._core?.buffers?.alt;
  if (!alt?.lines) return; // another xterm: a picture with dashes is better than a failed resize
  for (let y = 0; y < alt.lines.length; y++) {
    const line = alt.lines.get(y), last = terminal.cols - 1;
    if (!line || line.length <= terminal.cols) continue;
    if (line.getWidth(last) > 1) line.setCell(last, alt.getNullCell()); // half of a wide letter
    line.resize(terminal.cols, alt.getNullCell());
  }
}

/** Everything that draws the terminal's screen again, on a terminal that was reset and has the same width. */
export function storedScreen(terminal: Terminal, serializer: SerializeAddon, scrollback?: number): string {
  // Cells are plain text, so every control sequence here is the serializer's own.
  const stored = serializer.serialize({ scrollback })
    // For an empty row within a long line it moves "0 to the right". Terminals take 0 for 1, and its filling "-" stays in the first column.
    .replaceAll('\x1b[A\x1b[0C', '\x1b[A');
  const second = stored.indexOf(SECOND_SCREEN), normal = second < 0 ? stored : stored.slice(0, second);
  // It leaves out the empty rows at the end and moves the cursor down instead. On a page that has fewer rows by now, the cursor would
  // stop at the edge, on the last text, and the next output would replace that. Line feeds scroll there.
  return normal.replace(/\x1b\[(\d+)B/g, (_, rows) => '\n'.repeat(Number(rows)))
    // The switch to the second screen fills it with the current colour, and the serializer leaves a colour set there.
    + (second < 0 ? '' : `\x1b[m${stored.slice(second)}`) + paintedRows(terminal) + cursorColumn(terminal);
}
