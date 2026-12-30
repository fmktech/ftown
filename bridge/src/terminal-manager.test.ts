import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cutLongLines } from './stored-screen.js';
import { LAST_BYTES, LAST_BYTES_ALL, LAST_SCREENS, TerminalManager } from './terminal-manager.js';
import xtermHeadless from '@xterm/headless';

// Same full-height alternate-screen redraw as the captured restart failure,
// with fixture prompt text replacing the scratch shell's user/machine names.
function tmuxRedraw(rows: number): string {
  return `\x1b[?1049h\x1b[H\x1b[2J\x1b[1;${rows}r\x1b[H`
    + ['fixture ~ % echo PREMARK', 'PREMARK', 'fixture ~ % ', ...Array<string>(rows - 3).fill('')].map(line => `${line}\x1b[K`).join('\n')
    + '\x1b[3;13H';
}

describe('TerminalManager pre-attachment dimensions', () => {
  it('retains resize before first PTY bytes without eagerly allocating an emulator', async () => {
    const manager = new TerminalManager();
    manager.resize('restored', 126, 35);
    assert.equal(manager.has('restored'), false);
    assert.deepEqual(manager.getSize('restored'), { cols: 126, rows: 35 }, 'the program is started with it');
    manager.write('restored', tmuxRedraw(35));
    try {
      await new Promise<void>(resolve => manager.whenParsed('restored', resolve));
      assert.deepEqual(manager.getSize('restored'), { cols: 126, rows: 35 });
      assert.ok(manager.getScreen('restored').lines.some(line => line.includes('PREMARK')));
    } finally { manager.destroy('restored'); }
  });

  it('proves the captured redraw loses its prompt only when a 40-row stream reaches a smaller alternate buffer', async () => {
    for (const [viewportRows, redrawRows, containsPrompt] of [[35, 40, false], [40, 40, true], [35, 35, true]] as const) {
      const terminal = new xtermHeadless.Terminal({ cols: 126, rows: viewportRows, allowProposedApi: true });
      try {
        await new Promise<void>(resolve => terminal.write(tmuxRedraw(redrawRows), resolve));
        const lines = Array.from({ length: terminal.buffer.active.length }, (_, n) => terminal.buffer.active.getLine(n)?.translateToString(true) ?? '');
        assert.equal(lines.some(line => line.includes('PREMARK')), containsPrompt, `${redrawRows}-row redraw into ${viewportRows}-row viewport`);
      } finally { terminal.dispose(); }
    }
  });

  it('keeps the latest valid pending size, ignores invalid input and clears intent on destroy', () => {
    const manager = new TerminalManager();
    manager.resize('s1', 90, 30); manager.resize('s1', 126, 35);
    for (const [cols, rows] of [[0, 35], [126, -1], [NaN, 35], [126, Infinity], [80.5, 35], [126, 2.5], [1001, 35], [126, 1001]]) manager.resize('s1', cols, rows);
    manager.write('s1', '');
    try {
      assert.deepEqual(manager.getSize('s1'), { cols: 126, rows: 35 });
      manager.resize('s1', 0, 0); assert.deepEqual(manager.getSize('s1'), { cols: 126, rows: 35 });
      manager.resize('pending', 126, 35); manager.destroy('pending'); manager.write('pending', '');
      assert.deepEqual(manager.getSize('pending'), { cols: 120, rows: 40 });
      manager.resize('../invalid', 126, 35); manager.write('../invalid', '');
      assert.deepEqual(manager.getSize('../invalid'), { cols: 120, rows: 40 });
    } finally { manager.destroy('s1'); manager.destroy('pending'); manager.destroy('../invalid'); }
  });
});

describe('TerminalManager.whenParsed', () => {
  it('runs once the emulator holds exactly the bytes written before the call', async () => {
    const manager = new TerminalManager();
    try {
      manager.write('s1', 'OLD ');
      manager.write('s1', 'SAMETICK');
      // Same turn as the write: the emulator has not parsed it yet.
      assert.equal(manager.serialize('s1', 0).includes('SAMETICK'), false);
      const seen = await new Promise<string>((resolve) => {
        manager.whenParsed('s1', () => resolve(manager.serialize('s1', 0)));
        manager.write('s1', ' LATER');
      });
      assert.equal(seen.includes('OLD SAMETICK'), true);
      assert.equal(seen.includes('LATER'), false);
    } finally { manager.destroy('s1'); }
  });

  it('runs immediately for a session without an emulator', () => {
    const manager = new TerminalManager();
    let ran = false;
    manager.whenParsed('missing', () => { ran = true; });
    assert.equal(ran, true);
    assert.equal(manager.has('missing'), false);
  });

  it('settles exactly once when the emulator is destroyed while waiting', async () => {
    const manager = new TerminalManager();
    manager.write('s1', 'pending');
    let runs = 0;
    manager.whenParsed('s1', () => { runs++; });
    manager.destroy('s1');
    assert.equal(runs, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runs, 1);
  });
});

describe('TerminalManager.getSize', () => {
  it('knows the size of a program that has ended, for the next one: the last one said, also after the end', async () => {
    const manager = new TerminalManager();
    manager.write('s', 'one');
    manager.resize('s', 126, 38); // while output is unread
    manager.end('s');
    assert.equal(manager.has('s'), false);
    assert.deepEqual(manager.getSize('s'), { cols: 126, rows: 38 });
    manager.end('s'); // told twice
    assert.deepEqual(manager.getSize('s'), { cols: 126, rows: 38 });
    manager.resize('s', 90, 30);
    assert.deepEqual(manager.getSize('s'), { cols: 90, rows: 30 });
    manager.write('s', 'two');
    await new Promise<void>(resolve => manager.whenParsed('s', resolve));
    assert.deepEqual(manager.getSize('s'), { cols: 90, rows: 30 }, 'the next program has it');
    manager.destroy('s');
    assert.equal(manager.getSize('s'), undefined);
  });

  it('a terminal that is cleared while its program runs keeps its size', async () => {
    const manager = new TerminalManager();
    manager.write('s', 'before'); manager.resize('s', 126, 38);
    manager.clear('s');
    assert.equal(manager.has('s'), false);
    manager.write('s', tmuxRedraw(38));
    try {
      await new Promise<void>(resolve => manager.whenParsed('s', resolve));
      assert.deepEqual(manager.getSize('s'), { cols: 126, rows: 38 });
      assert.equal(manager.getScreen('s').lines.join('').includes('before'), false);
    } finally { manager.destroy('s'); }
  });

  it('keeps the size of the last 256 ended programs', () => {
    const manager = new TerminalManager();
    for (let i = 0; i <= 256; i++) { manager.write(`s${i}`, 'x'); manager.resize(`s${i}`, 100, 30); manager.end(`s${i}`); }
    assert.equal(manager.getSize('s0'), undefined);
    assert.deepEqual(manager.getSize('s1'), { cols: 100, rows: 30 });
    assert.deepEqual(manager.getSize('s256'), { cols: 100, rows: 30 });
  });

  it('does not allocate for an absent terminal and returns undefined after destroy', () => {
    const manager = new TerminalManager();
    assert.equal(manager.getSize('missing'), undefined);
    assert.equal(manager.has('missing'), false);
    manager.write('missing', '');
    manager.destroy('missing');
    assert.equal(manager.getSize('missing'), undefined);
    assert.equal(manager.has('missing'), false);
  });

  it('returns current dimensions as an independent copy', () => {
    const manager = new TerminalManager();
    manager.write('sized', '');
    try {
      manager.resize('sized', 80, 37);
      const size = manager.getSize('sized');
      assert.deepEqual(size, { cols: 80, rows: 37 });
      assert.ok(size);
      size.cols = 1;
      size.rows = 1;
      assert.deepEqual(manager.getSize('sized'), { cols: 80, rows: 37 });
    } finally { manager.destroy('sized'); }
  });
});

it('the current colour does not fill the screen of a full-screen program', async () => {
  const manager = new TerminalManager();
  manager.write('s', 'shell\r\n\x1b[?1049h\x1b[2J\x1b[Hquestion\x1b[41m');
  await new Promise<void>(resolve => manager.whenParsed('s', resolve));
  const viewer = new xtermHeadless.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  await new Promise<void>(resolve => viewer.write('\x1bc' + manager.serialize('s', 1000), resolve));
  const screen = viewer.buffer.active;
  assert.equal(screen.type, 'alternate');
  assert.equal(screen.getLine(0)!.translateToString(true).trimEnd(), 'question');
  assert.equal(screen.getLine(5)!.getCell(5)!.isBgDefault(), true);
  // The colour itself is kept for what the program prints next.
  await new Promise<void>(resolve => viewer.write('x', resolve));
  assert.equal(screen.getLine(0)!.getCell(8)!.getBgColor(), 1);
  manager.destroy('s');
  viewer.dispose();
});

const FULL = '\x1b[?1049h', LAST = '\x1b[1;120H';
const cells = (terminal: InstanceType<typeof xtermHeadless.Terminal>): string[] => Array.from({ length: 40 }, (_, y) => {
  const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY + y)!;
  return Array.from({ length: 120 }, (__, x) => {
    const cell = line.getCell(x)!;
    return [cell.getChars() || ' ', cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isInverse(), cell.isUnderline()].join();
  }).join(' ');
});

/** The stored screen must look the same when it is drawn, and go on the same way with the next output. */
for (const [name, output, next] of [
  ['a painted screen, text at the top, colour still set', `sh\r\n${FULL}\x1b[44m\x1b[2J\x1b[Htop`, 'x'],
  ['a painted screen, text at the top, colour reset', `sh\r\n${FULL}\x1b[44m\x1b[2J\x1b[Htop\x1b[m`, 'x'],
  ['a painted screen with text at the bottom', `sh\r\n${FULL}\x1b[44m\x1b[2J\x1b[Htop\x1b[40;1Hstatus\x1b[m`, 'x'],
  ['a painted normal screen', '\x1b[48;5;236m\x1b[2J\x1b[Htop\x1b[1;32m', 'x'],
  ['empty rows in two colours', `${FULL}\x1b[48;2;1;2;3m\x1b[2J\x1b[20;50H\x1b[41m\x1b[1J\x1b[H\x1b[mtop`, 'x'],
  ['a full row above other text', `${FULL}\r\nlow\x1b[H${'x'.repeat(120)}`, 'Y'],
  ['a full row, its last letter red, the program bold by now', `${FULL}\r\nlow\x1b[H${'x'.repeat(119)}\x1b[31;7mE\x1b[0;1m`, 'Y'],
  ['a full row that ends with a wide letter', `${FULL}\r\nlow\x1b[H${'x'.repeat(118)}\u4e2d`, 'Y'],
  ['a full status row as the last text, cursor elsewhere', `${FULL}one\x1b[40;1H\x1b[7m${'s'.repeat(120)}\x1b[0m\x1b[3;7H`, 'Y'],
  ['a full row as the last text at a shell prompt, cursor elsewhere', `${'s'.repeat(120)}\x1b[1;7H`, 'Y'],
  ['a full row with origin mode on', `${FULL}\r\nlow\x1b[4;1H${'x'.repeat(118)}\x1b[?6h\x1b[5;119Hyz`, 'Y'],
  ['the last letter of a full row changed later, cursor elsewhere', `${FULL}\r\nlow${LAST}E\x1b[5;5H`, 'Y'],
  ['a full row as the last text, cursor below it', `${FULL}\x1b[H${'x'.repeat(120)}\x1b[5;5H`, 'Y'],
] as const) {
  it(`the stored screen is complete: ${name}`, async () => {
    const manager = new TerminalManager();
    manager.write('s', output);
    await new Promise<void>(resolve => manager.whenParsed('s', resolve));
    const [program, viewer] = [0, 1].map(() => new xtermHeadless.Terminal({ cols: 120, rows: 40, allowProposedApi: true }));
    const write = (terminal: typeof program, data: string) => new Promise<void>(resolve => terminal!.write(data, resolve));
    await write(program, output); await write(viewer, '\x1bc' + manager.serialize('s', 1000));
    assert.deepEqual(cells(viewer!), cells(program!));
    await write(program, next); await write(viewer, next);
    assert.deepEqual(cells(viewer!), cells(program!));
    manager.destroy('s'); program!.dispose(); viewer!.dispose();
  });
}

/** Opened on a desktop, then on a phone: xterm keeps the longer lines of a full-screen program, but only `cols` of them are the screen. */
for (const [name, before, after] of [
  ['rows that go on in the next one', 'wide', `\x1b[H\x1b[2J${'k0001;'.repeat(20)}\x1b[5;1H${'x'.repeat(100)}\x1b[K\x1b[3;7H`],
  ['text beyond the new edge, not drawn again', `${'a'.repeat(120)}\x1b[2;1H${'b'.repeat(100)}\x1b[3;4H`, ''],
  ['a wide letter on the new edge', `${'a'.repeat(47)}\u4e2dend\x1b[2;1Hnext\x1b[3;4H`, ''],
] as const) {
  it(`the stored screen of a full-screen program that got narrower: ${name}`, async () => {
    const manager = new TerminalManager(), parsed = () => new Promise<void>(resolve => manager.whenParsed('s', resolve));
    const viewer = new xtermHeadless.Terminal({ cols: 48, rows: 23, allowProposedApi: true });
    try {
      manager.resize('s', 120, 23); manager.write('s', `sh\r\n${FULL}\x1b[H${before}`); await parsed();
      manager.resize('s', 48, 23); manager.write('s', after); await parsed();
      const stored = manager.getScreen('s').lines.map(line => line.trimEnd());
      await new Promise<void>(resolve => viewer.write('\x1bc' + manager.serialize('s', 1000), resolve));
      const shown = viewer.buffer.active;
      assert.deepEqual(Array.from({ length: 23 }, (_, y) => shown.getLine(y)!.translateToString(true).trimEnd()), stored);
      assert.ok(stored.every(line => line.length <= 48) && stored.some(line => line));
      assert.deepEqual([shown.cursorX, shown.cursorY], after ? [6, 2] : [3, 2]);
    } finally { manager.destroy('s'); viewer.dispose(); }
  });
}

/** A program erases a row in the middle of a long line: the row is empty, and the next one still belongs to the line. */
it('the stored screen of an erased row within a long line stays empty', async () => {
  const manager = new TerminalManager(), viewer = new xtermHeadless.Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  try {
    manager.write('s', `${'a'.repeat(120)}${'b'.repeat(120)}ccc\x1b[A\x1b[2K\x1b[B`);
    await new Promise<void>(resolve => manager.whenParsed('s', resolve));
    await new Promise<void>(resolve => viewer.write('\x1bc' + manager.serialize('s', 1000), resolve));
    const lines = [0, 1, 2].map(y => viewer.buffer.active.getLine(y)!);
    assert.deepEqual(lines.map(line => line.translateToString(true)), ['a'.repeat(120), '', 'ccc']);
    assert.deepEqual(lines.map(line => line.isWrapped), [false, false, true]);
  } finally { manager.destroy('s'); viewer.dispose(); }
});

/** The page changed its size while the screen was on its way: it is drawn on fewer rows than it was stored for. */
for (const [name, end] of [['the cursor on the next row', '\r\n'], ['empty rows before the cursor', '\r\n\r\n\r\n']] as const) {
  it(`the next output does not replace the last text on a page that got lower: ${name}`, async () => {
    const manager = new TerminalManager(), viewer = new xtermHeadless.Terminal({ cols: 120, rows: 18, scrollback: 1000, allowProposedApi: true });
    try {
      const text = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\r\n') + end;
      manager.write('s', text);
      await new Promise<void>(resolve => manager.whenParsed('s', resolve));
      await new Promise<void>(resolve => viewer.write(`\x1bc${manager.serialize('s', 1000)}next`, resolve));
      const { active } = viewer.buffer;
      assert.deepEqual(Array.from({ length: active.length }, (_, y) => active.getLine(y)!.translateToString(true)), `${text}next`.split('\r\n'));
    } finally { manager.destroy('s'); viewer.dispose(); }
  });
}

it('an xterm that is built differently inside does not make a resize fail', () => {
  for (const other of [{}, { _core: {} }, { _core: { buffers: {} } }, { _core: { buffers: { alt: {} } } }]) {
    cutLongLines({ cols: 48, rows: 23, ...other } as unknown as Parameters<typeof cutLongLines>[0]);
  }
});

describe('output that came before a change of size', () => {
  const long = 'x'.repeat(100), text = (manager: TerminalManager) => manager.getScreen('s').lines.map(line => line.trimEnd()).filter(Boolean);
  const parsed = (manager: TerminalManager) => new Promise<void>(resolve => manager.whenParsed('s', resolve));
  const at120 = `KEEP\r\n${long}\r\n\x1b[2A\x1b[2KKEPT\x1b[2B\r`;

  it('is read at the size it was made for, and a screen asked for after the change comes after it', async () => {
    const inTurn = new TerminalManager(), waited = new TerminalManager();
    try {
      for (const manager of [inTurn, waited]) manager.resize('s', 120, 20);
      waited.write('s', at120); await parsed(waited); waited.resize('s', 60, 20);
      inTurn.write('s', at120); inTurn.resize('s', 60, 20);
      assert.deepEqual(inTurn.getSize('s'), { cols: 60, rows: 20 }, 'the size said last');
      await parsed(inTurn);
      assert.deepEqual(text(inTurn), ['KEPT', 'x'.repeat(60), 'x'.repeat(40)]);
      assert.equal(inTurn.serialize('s', 100), waited.serialize('s', 100));
    } finally { inTurn.destroy('s'); waited.destroy('s'); }
  });

  it('only sizes up to 1000 by 1000 are taken, whether output is unread or not', async () => {
    const manager = new TerminalManager();
    try {
      manager.resize('s', 120, 20); manager.write('s', 'text');
      for (const unread of [true, false]) {
        for (const [cols, rows] of [[1001, 20], [120, 1001]] as const) manager.resize('s', cols, rows);
        assert.deepEqual(manager.getSize('s'), { cols: 120, rows: 20 }, `unread: ${unread}`);
        await parsed(manager);
      }
      manager.resize('s', 1000, 1000);
      assert.deepEqual(manager.getSize('s'), { cols: 1000, rows: 1000 });
      assert.deepEqual(text(manager), ['text']);
    } finally { manager.destroy('s'); }
  });

  it('several changes: output between them is read at its own size, and the last one stays', async () => {
    const manager = new TerminalManager();
    try {
      manager.resize('s', 120, 20); manager.write('s', at120);
      manager.resize('s', 80, 20); manager.resize('s', 60, 20);
      manager.write('s', `${'y'.repeat(70)}\x1b[A\x1b[2K`); // two rows at 60 columns
      manager.resize('s', 90, 20); manager.resize('s', 100, 25);
      assert.deepEqual(manager.getSize('s'), { cols: 100, rows: 25 });
      await parsed(manager);
      assert.deepEqual(manager.getSize('s'), { cols: 100, rows: 25 });
      assert.deepEqual(text(manager), ['KEPT', long, 'y'.repeat(10)]);
      manager.resize('s', 120, 20);
      assert.deepEqual(manager.getSize('s'), { cols: 120, rows: 20 });
    } finally { manager.destroy('s'); }
  });

  it('a full-screen program that got narrower meanwhile has no long lines left', async () => {
    const manager = new TerminalManager(), waited = new TerminalManager();
    try {
      for (const m of [manager, waited]) { m.resize('s', 120, 20); m.write('s', `\x1b[?1049h\x1b[H${long}`); }
      await parsed(waited); manager.resize('s', 60, 20); waited.resize('s', 60, 20);
      await parsed(manager);
      assert.equal(manager.serialize('s', 100), waited.serialize('s', 100));
    } finally { manager.destroy('s'); waited.destroy('s'); }
  });

  it('a terminal that ends, and one of the same name after it, are not touched by a change that waited', async () => {
    const manager = new TerminalManager();
    try {
      manager.resize('s', 120, 20); manager.write('s', at120); manager.resize('s', 60, 20);
      manager.destroy('s'); manager.write('s', 'new');
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(manager.getSize('s'), { cols: 120, rows: 40 });
    } finally { manager.destroy('s'); }
  });
});

it('the stored screen of a shell fits a page with more rows: typing goes on at the prompt', async () => {
  const manager = new TerminalManager();
  manager.write('s', Array.from({ length: 100 }, (_, i) => `line ${i}\r\n`).join('') + '$ ');
  await new Promise<void>(resolve => manager.whenParsed('s', resolve));
  const page = new xtermHeadless.Terminal({ cols: 120, rows: 55, allowProposedApi: true });
  await new Promise<void>(resolve => page.write(`\x1bc${manager.serialize('s', 1000)}typed`, resolve));
  const { active } = page.buffer;
  assert.equal(active.getLine(active.baseY + active.cursorY)!.translateToString(true), '$ typed');
  manager.destroy('s'); page.dispose();
});

it('hands over the last screen, with output not read yet, before it lets go of a program', async () => {
  const manager = new TerminalManager();
  manager.write('s', 'fatal: disk full');
  const screen = await new Promise<string>(resolve => { manager.onEnding = id => id === 's' ? resolve : undefined; manager.destroy('s'); });
  assert.match(screen, /fatal: disk full/);
  assert.equal(manager.has('s'), false);
});

describe('the last screen of an ended program', () => {
  const ended = async (manager: TerminalManager, id: string, text: string) => { manager.write(id, text); manager.end(id); await new Promise<void>(resolve => manager.whenParsed(id, resolve)); };

  it('stays when the emulator has gone, with the output that was not read yet', async () => {
    const manager = new TerminalManager();
    await ended(manager, 's', 'first\r\nlast');
    assert.equal(manager.has('s'), false); assert.equal(manager.serialize('s'), '');
    assert.match(manager.lastScreen('s'), /first\r\nlast/);
  });

  it('goes with new output, when it is cleared and when it is forgotten, also before the last output was read', async () => {
    const manager = new TerminalManager();
    for (const go of [() => manager.write('s', 'new'), () => manager.destroy('s'), () => manager.forgetLast('s')]) {
      await ended(manager, 's', 'old'); assert.match(manager.lastScreen('s'), /old/);
      go(); assert.equal(manager.lastScreen('s'), ''); manager.destroy('s');
      manager.write('s', 'old'); manager.end('s'); go();
      await new Promise(resolve => setImmediate(resolve)); await new Promise<void>(resolve => manager.whenParsed('s', resolve));
      assert.equal(manager.lastScreen('s'), ''); manager.destroy('s');
    }
  });

  it('takes only so much memory: a long history goes before the screen, the oldest program before the newest', async () => {
    const manager = new TerminalManager(50_000, 200), line = `${'\u4e2d'.repeat(95)}\r\n`;
    await ended(manager, 'long', `${line.repeat(990)}end`);
    assert.match(manager.lastScreen('long'), /end/); assert.ok(manager.lastScreen('long').length < LAST_BYTES / 10, 'the screen alone');
    for (let i = 0; i < LAST_SCREENS; i++) await ended(manager, `s${i}`, `text ${i}`);
    assert.equal(manager.lastScreen('long'), ''); assert.match(manager.lastScreen('s0'), /text 0/);
    const large = `${line.repeat(800)}end`, count = LAST_SCREENS / 2;
    for (let i = 0; i < count; i++) await ended(manager, `large${i}`, large);
    const all = Array.from({ length: count }, (_, i) => manager.lastScreen(`large${i}`)).map(screen => Buffer.byteLength(screen));
    assert.equal(all[0], 0); assert.ok(all.at(-1)! > 100_000); assert.ok(all.reduce((sum, length) => sum + length, 0) <= LAST_BYTES_ALL);
    assert.equal(manager.lastScreen('s0'), '');
  });
});
