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

it("differs by the size", async () => {
  expect(await state(QUESTION, { cols: 31 })).not.toBe(await state(QUESTION));
  expect(await state(QUESTION, { rows: 6 })).not.toBe(await state(QUESTION));
});

it("means the screen, not what the person has scrolled to", async () => {
  const term = await screen("1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7");
  const before = screenState(term);
  term.scrollToTop();
  expect(screenState(term)).toBe(before);
});
