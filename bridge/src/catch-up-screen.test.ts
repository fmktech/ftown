import { it } from 'node:test';
import assert from 'node:assert/strict';
import headless, { type Terminal as TerminalType } from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import { betweenSequences, catchUpScreen } from './stored-screen.js';

const COLS = 24, ROWS = 6;
function open() {
  const terminal = new headless.Terminal({ cols: COLS, rows: ROWS, scrollback: 500, allowProposedApi: true }), serializer = new serialize.SerializeAddon();
  terminal.loadAddon(serializer);
  return { terminal, serializer, write: (data: string) => new Promise<void>(resolve => terminal.write(data, resolve)) };
}
/** All that a person can see or a program relies on. */
function state(terminal: TerminalType) {
  const core = (terminal as any)._core, buffer = terminal.buffer.active;
  const rows = Array.from({ length: ROWS }, (_, y) => Array.from({ length: COLS }, (__, x) => {
    const cell = buffer.getLine(buffer.baseY + y)!.getCell(x)!;
    return [cell.getChars() || ' ', cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isInverse(), cell.isUnderline()].join();
  }).join(' '));
  return { rows, type: buffer.type, x: buffer.cursorX, y: buffer.cursorY, hidden: core.coreService.isCursorHidden, mouse: core.coreMouseService.activeEncoding,
    top: core.buffer.scrollTop, bottom: core.buffer.scrollBottom, ...terminal.modes };
}
const history = (terminal: TerminalType) => Array.from({ length: terminal.buffer.normal.baseY }, (_, y) => terminal.buffer.normal.getLine(y)!.translateToString(true));

const PROGRAMS: Record<string, string> = {
  shell: `$ ls\r\n${Array.from({ length: 14 }, (_, i) => `\x1b[3${i % 8}mfile ${i}\x1b[0m \x1b[1mok\x1b[0m\r\n`).join('')}${'w'.repeat(COLS)}Wrapped\r\n$ \x1b[?2004h\x1b[32mtyped`,
  'full screen': `$ \x1b[33mrun\r\n\x1b[?1049h\x1b[?1h\x1b=\x1b[44m\x1b[2J\x1b[H\x1b[1mTitle\x1b[0m\x1b[?25l\x1b[2;5r\x1b[?1000h\x1b[?1006h\x1b[5;1Hone\r\ntwo\r\n\x1b[7mthree`
    + `\x1b[3;4H\x1b[35m\x1b7\x1b[6;1H\x1b[0;41mstatus\x1b[K\x1b8here\x1b[4h\x1b[3;4Hin\x1b[4l\x1b[r\x1b[1;1H${'f'.repeat(COLS)}\x1b[31mG\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?1l\x1b>\x1b[?1049lback\r\n$ `,
  origin: `\x1b[?1049h\x1b[2;5r\x1b[?6h\x1b[2;3Hin\x1b[4;1H\u4e2d\u6587\r\nnext\x1b[1;${COLS}HZQ\x1b[?6l\x1b[H.`,
  'character set': `\x1b[?1049h\x1b[2;2H\x1b(0lqqk\x1b(B box\x1b]0;title\x07 end`,
};

for (const [name, output] of Object.entries(PROGRAMS)) {
  it(`a page that missed a part shows the right screen and keeps its history: ${name}`, async () => {
    let checked = 0;
    for (let from = 0; from < output.length; from += 13) for (let to = from + 1; to <= output.length; to += 11) {
      const page = open(), computer = open(), what = `${from} to ${to}`;
      await page.write(output.slice(0, from)); await computer.write(output.slice(0, to));
      const before = [...history(page.terminal)];
      if (!betweenSequences(computer.terminal)) continue;
      await page.write(catchUpScreen(computer.terminal, computer.serializer));
      assert.deepEqual(state(page.terminal), state(computer.terminal), what);
      assert.deepEqual(history(page.terminal).slice(0, before.length), before, what);
      await page.write(output.slice(to)); await computer.write(output.slice(to));
      assert.deepEqual(state(page.terminal), state(computer.terminal), `${what}, at the end`);
      page.terminal.dispose(); computer.terminal.dispose(); checked++;
    }
    assert.ok(checked > 3, String(checked));
  });
}

it('what was visible at a shell prompt goes to the history, with one empty line where output is missing', async () => {
  const page = open(), computer = open();
  await page.write('one\r\ntwo\r\n$ '); await computer.write(`one\r\ntwo\r\n$ ${'lost\r\n'.repeat(20)}$ now`);
  await page.write(catchUpScreen(computer.terminal, computer.serializer));
  assert.deepEqual(history(page.terminal).filter((line, i, all) => line || i === all.length - 1), ['one', 'two', '$ ', '']);
  assert.deepEqual(state(page.terminal), state(computer.terminal));
});

it('a program finds the place and the colours it saved before the skipped part ended', async () => {
  const page = open(), computer = open(), skipped = '\x1b[?1049h\x1b[3;9H\x1b[1;35m\x1b7\x1b[0m\x1b[H', rest = '\x1b8here';
  await computer.write(skipped);
  await page.write(catchUpScreen(computer.terminal, computer.serializer)); await page.write(rest); await computer.write(rest);
  assert.deepEqual(state(page.terminal), state(computer.terminal));
  assert.match(page.terminal.buffer.active.getLine(2)!.translateToString(), /^ {8}here/);
});

it('a scroll region of the shell is still there after a full-screen program', async () => {
  const page = open(), computer = open(), skipped = '\x1b[2;4r\x1b[3;2Hshell\x1b[?1049h\x1b[Hprogram', rest = `\x1b[?1049l>${'\r\nline'.repeat(5)}`;
  await computer.write(skipped);
  await page.write(catchUpScreen(computer.terminal, computer.serializer));
  assert.deepEqual(state(page.terminal), state(computer.terminal));
  await page.write(rest); await computer.write(rest);
  assert.deepEqual(state(page.terminal), state(computer.terminal));
});

it('the shell writes on in the right column after a full-screen program, wherever its cursor was', async () => {
  for (const shell of ['\x1b[3;1Htext\x1b[2;8H', `${'f'.repeat(COLS)}\r\n`, `${'f'.repeat(COLS)}\x1b[2;5H`, `\x1b[4;1H${'f'.repeat(COLS - 1)}\x1b[2;9H`, `a\r\n${'f'.repeat(COLS)}\x1b[1;20H`, `${'f'.repeat(COLS + 3)}\x1b[5;4H`, '\u4e2d\u6587\x1b[1;3H']) {
    const page = open(), computer = open(), rest = '\x1b[?1049l>';
    await computer.write(`${shell}\x1b[?1049h\x1b[Hprogram`);
    await page.write(catchUpScreen(computer.terminal, computer.serializer)); await page.write(rest); await computer.write(rest);
    assert.deepEqual(state(page.terminal), state(computer.terminal), JSON.stringify(shell));
  }
});

it('no catch-up in the middle of a sequence or while letters are drawn as lines', async () => {
  const { terminal, write } = open();
  for (const [data, possible] of [['text', true], ['\x1b[3', false], ['1m', true], ['\x1b]0;ti', false], ['tle\x07', true], ['\x1b(0', false], ['qq\x1b(B', true]] as const) {
    await write(data);
    assert.equal(betweenSequences(terminal), possible, JSON.stringify(data));
  }
});
