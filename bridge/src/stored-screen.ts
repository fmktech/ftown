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
 * After a full row the cursor waits behind the last column, and the next letter goes to the next row. The serializer can only put
 * it ON the last column, where the next letter would replace the last one. Writing that letter again brings the waiting back.
 */
function behindLastColumn(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  if (buffer.cursorX < terminal.cols) return '';
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  let x = terminal.cols - 1, cell = line?.getCell(x);
  if (cell?.getWidth() === 0) cell = line?.getCell(--x);
  if (!cell) return '';
  // As the serializer does: xterm offers no other way to the style that the next output gets.
  const next = (terminal as unknown as { _core: { _inputHandler: { _curAttrData: IBufferCell } } })._core._inputHandler._curAttrData;
  return `\x1b[${x + 1}G${style(cell)}${cell.getChars() || ' '}${style(next)}`;
}

/** Everything that draws the terminal's screen again, on a terminal that was reset and has the same size. */
export function storedScreen(terminal: Terminal, serializer: SerializeAddon, scrollback?: number): string {
  // The switch to the second screen fills it with the current colour, and the serializer leaves a colour set there.
  // Cells are plain text, so the switch can only be the serializer's own.
  return serializer.serialize({ scrollback }).replace(SECOND_SCREEN, `\x1b[m${SECOND_SCREEN}`) + paintedRows(terminal) + behindLastColumn(terminal);
}
