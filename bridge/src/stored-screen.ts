import type { IBufferCell, Terminal } from '@xterm/headless';
import type { SerializeAddon } from '@xterm/addon-serialize';
import { OUTPUT_SKIPPED } from './protocol/terminal-screen.js';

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
function letterBeforeCursor(terminal: Terminal): { x: number; text: string } | undefined {
  const buffer = terminal.buffer.active;
  if (buffer.cursorX < terminal.cols) return undefined;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  let x = terminal.cols - 1, cell = line?.getCell(x);
  if (cell?.getWidth() === 0) cell = line?.getCell(--x);
  if (!cell) return undefined;
  // As the serializer does: xterm offers no other way to the style that the next output gets.
  const next = inside(terminal)._inputHandler._curAttrData;
  return { x, text: style(cell) + (cell.getChars() || ' ') + style(next) };
}

/**
 * The switch to the second screen fills it with the current colour, and the serializer leaves one set there. It would also become
 * the colour that the shell gets back at the end of the program. Cells are plain text, so the switch can only be the serializer's own.
 */
function secondScreen(terminal: Terminal, screen: string): string {
  return screen.replace(SECOND_SCREEN, () => `${style(inside(terminal).buffers.normal.savedCurAttrData)}\x1b7\x1b[m\x1b[?1047h\x1b[H`);
}

/** Everything that draws the terminal's screen again, on a terminal that was reset and has the same size. */
export function storedScreen(terminal: Terminal, serializer: SerializeAddon, scrollback?: number): string {
  const letter = letterBeforeCursor(terminal), { cursorX, cursorY, type } = terminal.buffer.active, column = (letter?.x ?? cursorX) + 1;
  // The serializer can end one column too far left. A shell keeps the row it gave: on a page with more rows, history stands above.
  // With origin mode on, xterm also changes the row when it goes to a column.
  const place = type === 'alternate' ? `\x1b[${cursorY + 1};${column}H` : terminal.modes.originMode ? '' : `\x1b[${column}G`;
  return secondScreen(terminal, serializer.serialize({ scrollback })) + paintedRows(terminal) + place + (letter?.text ?? '');
}

/** What the public interface does not show. Every field is checked by the tests of the catch-up. */
interface Inside {
  _core: {
    buffers: { normal: { savedCurAttrData: IBufferCell } };
    _charsetService: { charset: unknown };
    buffer: { scrollTop: number; scrollBottom: number; savedX: number; savedY: number; savedCurAttrData: IBufferCell };
    coreService: { isCursorHidden: boolean };
    mouseStateService?: { activeEncoding: string };
    coreMouseService?: { activeEncoding: string };
    _inputHandler: { _curAttrData: IBufferCell; _parser: { currentState: number } };
  };
}
const inside = (terminal: Terminal) => (terminal as unknown as Inside)._core;

/** False in the middle of a control sequence, whose rest would be printed as text after a catch-up, and while another character set is on. */
export function betweenSequences(terminal: Terminal): boolean {
  return inside(terminal)._inputHandler._parser.currentState === 0 && !inside(terminal)._charsetService.charset;
}

/** Ends whatever sequence the page is in and takes back what a program can have changed. No full reset: that would empty the history. */
const TAKE_BACK = '\x18\x1b\\\x1b[?1049l\x1b[!p\x1b[?6l\x1b[4l\x1b[?7h\x1b[r\x1b[m\x1b(B\x0f\x1b[?1l\x1b>\x1b[?2004l\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?1016l\x1b[?45l';

/**
 * Goes to a page of the same size as ordinary output, in place of a part that was skipped. The page keeps its history and shows
 * exactly the screen of now, so that the output after it fits.
 */
export function catchUpScreen(terminal: Terminal, serializer: SerializeAddon): string {
  const core = inside(terminal), { buffer } = core, { cursorX, cursorY, type } = terminal.buffer.active;
  const content = serializer.serialize({ scrollback: 0, excludeModes: true });
  const modes = serializer.serialize({ scrollback: 0 }).slice(content.length);
  // Not "go to column": with origin mode on, xterm also changes the row then.
  const letter = letterBeforeCursor(terminal), place = (x: number, y: number) => `\x1b[${y + 1};${Math.min(x, terminal.cols - 1) + 1}H`;
  const mouse = (core.mouseStateService ?? core.coreMouseService)?.activeEncoding;
  // What is visible at a shell prompt belongs to the history. A full-screen program has none.
  const keep = type === 'normal' ? `\x1b[${terminal.rows};1H${'\n'.repeat(terminal.rows + 1)}` : '';
  return TAKE_BACK + keep + '\x1b[H\x1b[2J' + (keep && OUTPUT_SKIPPED)
    + secondScreen(terminal, content) + paintedRows(terminal)
    + place(buffer.savedX, Math.max(0, buffer.savedY - terminal.buffer.active.baseY)) + style(buffer.savedCurAttrData) + '\x1b7'
    + `\x1b[${buffer.scrollTop + 1};${buffer.scrollBottom + 1}r` + modes
    + place(letter?.x ?? cursorX, cursorY - (terminal.modes.originMode ? buffer.scrollTop : 0)) + (letter?.text ?? style(core._inputHandler._curAttrData))
    + (mouse === 'SGR' ? '\x1b[?1006h' : mouse === 'SGR_PIXELS' ? '\x1b[?1016h' : '') + (core.coreService.isCursorHidden ? '\x1b[?25l' : '\x1b[?25h');
}
