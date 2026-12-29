// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import { screenState } from "./screen-state";

async function screen(data: string, options: { cols?: number; rows?: number; scrollback?: number } = {}) {
  const term = new Terminal({ cols: 30, rows: 5, allowProposedApi: true, ...options });
  await new Promise<void>(done => term.write(data, done));
  return term;
}
const state = async (...args: Parameters<typeof screen>) => screenState(await screen(...args));
const QUESTION = "Allow this command?\r\n\x1b[7m1. Yes\x1b[0m\r\n2. No\x1b[2;1H";

it("is the same for the same screen, however it was drawn", async () => {
  expect(await state(QUESTION)).toBe(await state("old text\x1bc" + QUESTION));
  expect(await state("a b")).toBe(await state("a\x1b[Cb"));
  expect(await state("1\r\n2\r\n3\r\n4\r\n5\r\n6")).toBe(await state("2\r\n3\r\n4\r\n5\r\n6"));
});

it.each([
  ["one character", QUESTION.replace("this", "that")],
  ["the chosen line, shown by colour only", "Allow this command?\r\n1. Yes\r\n\x1b[7m2. No\x1b[0m\x1b[2;1H"],
  ["a foreground colour", QUESTION.replace("\x1b[7m", "\x1b[7;31m")],
  ["a background colour", QUESTION.replace("\x1b[7m", "\x1b[7;41m")],
  ["bold", QUESTION.replace("\x1b[7m", "\x1b[7;1m")],
  ["hidden text", QUESTION.replace("\x1b[7m", "\x1b[7;8m")],
  ["the cursor's place", QUESTION + "\x1b[3;1H"],
  ["the alternate screen", "\x1b[?1049h\x1b[H" + QUESTION],
  ["application cursor keys", QUESTION + "\x1b[?1h"],
  ["bracketed paste", QUESTION + "\x1b[?2004h"],
])("differs by %s", async (_name, other) => { expect(await state(other)).not.toBe(await state(QUESTION)); });

it("is the same in another size while all of it ends clear of the edges", async () => {
  for (const size of [{ cols: 31 }, { rows: 4 }, { rows: 6 }, { cols: 21, rows: 9 }]) expect(await state(QUESTION, size)).toBe(await state(QUESTION));
  const term = await screen("bash$ "), before = screenState(term); term.resize(40, 3); expect(screenState(term)).toBe(before);
});

// At an edge something may be cut off that nobody sees.
it.each<[string, string, { cols?: number; rows?: number }]>([
  ["a line that ends at the right edge", QUESTION, { cols: 19 }],
  ["text in the last line", QUESTION, { rows: 3 }],
  ["the cursor in the last line", "$ \x1b[4;1H", { rows: 4 }],
  ["the cursor at the right edge", "$ \x1b[1;20H", { cols: 20 }],
  ["a coloured cell without text at the right edge", "$ \x1b[2;20H\x1b[41m \x1b[0m\x1b[1;3H", { cols: 20 }],
  ["a wide character that ends at the right edge", "\u5168\u90e8\u6d88\u53bb\x1b[2;1H", { cols: 8 }],
  ["one column left, where the next wide character does not fit", "\u5168\u90e8\u6d88\u53bb\x1b[2;1H", { cols: 9 }],
  ["an emoji at the right edge", "ok \u{1f600}\x1b[2;1H", { cols: 5 }],
  ["a coloured last line without text", "$ \x1b[4;1H\x1b[41m \x1b[0m\x1b[1;3H", { rows: 4 }],
])("differs by the size with %s", async (_name, text, size) => { expect(await state(text, size)).not.toBe(await state(text)); });

it("differs by coloured cells without text", async () => { expect(await state("$ \x1b[41m  \x1b[0m\x1b[1;3H")).not.toBe(await state("$ ")); });

it("means the screen, not what the person has scrolled to", async () => {
  const term = await screen("1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7");
  const before = screenState(term);
  term.scrollToTop();
  expect(screenState(term)).toBe(before);
});
