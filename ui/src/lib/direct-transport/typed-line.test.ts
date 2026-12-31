// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { screenState } from "../pq/screen-state";
import { TypedLine } from "./typed-line";

afterEach(() => { vi.useRealTimers(); });
let line: TypedLine;
beforeEach(() => { line = new TypedLine(); });
async function screen(data: string, options: { cols?: number; rows?: number } = {}, run = 1) {
  const term = new Terminal({ cols: 30, rows: 5, allowProposedApi: true, ...options });
  await new Promise<void>(done => term.write(data, done));
  return `${run}\n${screenState(term)}`;
}
/** "a" was typed and seen; "b" and "c" went out after it, and the computer has written all three. */
async function typed(prompt = "$ ", options = {}) {
  const [empty, seen] = [await screen(prompt, options), await screen(prompt + "a", options)];
  line.typed(1, "a", empty); line.typed(2, "b", seen); line.typed(3, "c", seen); line.wrote(3);
  return seen;
}

it("knows its own letters, all of them or a beginning, and nothing else", async () => {
  const seen = await typed();
  expect(line.change(seen, await screen("$ abc"))).toBe("whole");
  expect(line.change(seen, await screen("$ ab"))).toBe("part");
  for (const other of ["$ abd", "$ abcd", "$ acb", "$ aabc", "$ ", "$ abc\r\n$ "]) expect([other, line.change(seen, await screen(other))]).toEqual([other, "other"]);
});

it("takes them for whole only once the computer has written them", async () => {
  const empty = await screen("$ "), seen = await screen("$ a");
  line.typed(1, "a", empty); line.typed(2, "b", seen); line.wrote(1);
  expect(line.change(seen, await screen("$ ab"))).toBe("part");
  line.wrote(2); expect(line.change(seen, await screen("$ ab"))).toBe("whole");
});

it("does not know a letter that the computer never wrote", async () => {
  const seen = await typed(); line.typed(4, "d", seen); line.endsAt(3);
  expect(line.change(seen, await screen("$ abc"))).toBe("whole");
  expect(line.change(seen, await screen("$ abcd"))).toBe("other");
});

// A question answered with one key: the letter is seen, but nobody knew before that letters are.
it("does not trust the first letter after a new screen", async () => {
  const question = await screen("Delete a? ");
  line.typed(1, "y", question); line.wrote(1);
  expect(line.change(question, await screen("Delete a? y"))).toBe("other");
});

it.each([["Enter", "\r"], ["an arrow", "\x1b[D"], ["Ctrl-C", "\x03"], ["a paste", "\x1b[200~b\x1b[201~"], ["a letter of two columns", "\u5168"], ["a letter that joins", "\u0301"]])("begins anew with %s", async (_name, key) => {
  const seen = await typed(); line.typed(4, key, seen); line.typed(5, "d", seen); line.wrote(5);
  expect(line.change(seen, await screen("$ abcd"))).toBe("other");
});

it("begins anew when something else has changed between two letters", async () => {
  const seen = await typed(), moved = await screen("done\r\n$ abc"); line.typed(4, "d", moved); line.wrote(4);
  expect(line.change(moved, await screen("done\r\n$ abcd"))).toBe("other");
  expect(line.change(seen, await screen("$ abcd"))).toBe("other");
});

it("counts letters that look alike", async () => {
  const empty = await screen("$ "), seen = await screen("$ a");
  line.typed(1, "a", empty); line.typed(2, "a", seen); line.typed(3, "a", seen); line.wrote(3);
  expect(line.change(seen, await screen("$ aa"))).toBe("part"); expect(line.change(seen, await screen("$ aaa"))).toBe("whole");
});

it("counts from the screen the held letter was typed for, also when it was seen later or earlier than others", async () => {
  const seen = await typed(), more = await screen("$ ab");
  line.typed(4, "d", more); line.wrote(4);
  expect(line.change(more, await screen("$ abcd"))).toBe("whole"); expect(line.change(more, await screen("$ abc"))).toBe("part");
  expect(line.change(seen, await screen("$ abcd"))).toBe("other"); // all sent for that screen is written: nothing is held for it
  line = new TypedLine(); await typed(); line.typed(4, "d", seen); line.typed(5, "e", more); line.endsAt(3);
  expect(line.change(seen, await screen("$ abc"))).toBe("whole");
});

it.each<[string, string, string, object?]>([
  ["text to the right of the cursor", "$ a", "$ abc\x1b[90m more\x1b[5D"],
  ["a suggestion that goes", "$ a\x1b[90mpple\x1b[0m\x1b[4D", "$ abc"],
  ["letters put into the middle of a line", "$ axyz\x1b[3D", "$ abcxyz\x1b[3D"],
  ["letters written over others", "$ axyz\x1b[3D", "$ abcz\x1b[1D"],
  ["a letter written over the same one", "$ abc\x1b[2D", "$ abc"],
  ["a colour", "$ a", "$ a\x1b[31mbc"],
  ["another colour of what stood there", "$ a", "$ \x1b[32ma\x1b[0mbc"],
  ["the cursor beside the letters", "$ a", "$ abc \x1b[2D"],
  ["another line", "1s\r\n$ a", "2s\r\n$ abc"],
  ["a line more", "$ a", "$ abc\r\nhint\x1b[1;6H"],
  ["a mode", "$ a", "\x1b[?1h$ abc"],
  ["the edge", "$ a", "$ abc", { cols: 6 }],
  ["the edge below a line that reaches it", "------\r\n$ a", "------\r\n$ abc", { cols: 6 }],
])("takes %s for another screen", async (_name, before, after, options = {}) => {
  const empty = await screen(before.replace("a", ""), options), seen = await screen(before, options);
  line.typed(1, "a", empty);
  // As if "a" had been seen where it was typed, whatever else the line shows.
  Object.assign(line, { last: { screen: seen, shown: 1 } });
  line.typed(2, "b", seen); line.typed(3, "c", seen); line.wrote(3);
  expect(line.change(seen, await screen(after, options))).toBe("other");
});

it("knows letters in a box, whose frame stays where it was", async () => {
  const box = (text: string) => `+--------+\r\n|> ${text.padEnd(6)}|\r\n+--------+\x1b[2;${4 + text.length}H`, seen = await screen(box("a"));
  line.typed(1, "a", await screen(box(""))); line.typed(2, "b", seen); line.wrote(2);
  expect(line.change(seen, await screen(box("ab")))).toBe("whole");
  expect(line.change(seen, await screen(box("ab").replace("ab    |", "ab     |")))).toBe("other");
});

// It took "y" and said nothing, then showed "n": nobody knows what "y" did.
it("does not know a letter behind one that was never shown", async () => {
  const seen = await screen("$ a"); line.typed(1, "a", await screen("$ ")); line.typed(2, "y", seen); line.typed(3, "n", seen); line.wrote(3);
  expect(line.change(seen, await screen("$ an"))).toBe("other");
});

it("takes the same letters in a new run of the terminal for another screen", async () => {
  const seen = await typed(); expect(line.change(seen, await screen("$ abc", {}, 2))).toBe("other");
});

it("knows letters in the colour of the line, and spaces", async () => {
  const look = "\x1b[1;33m> ", empty = await screen(look), seen = await screen(look + "a");
  line.typed(1, "a", empty); line.typed(2, "b", seen); line.wrote(2);
  expect(line.change(seen, await screen(look + "ab"))).toBe("whole");
  line = new TypedLine(); const plain = await screen("$ a");
  line.typed(1, "a", await screen("$ ")); line.typed(2, " ", plain); line.typed(3, "b", plain); line.wrote(3);
  expect(line.change(plain, await screen("$ a "))).toBe("part"); expect(line.change(plain, await screen("$ a b"))).toBe("whole");
});

it("shows nothing for a password, so nothing is its own", async () => {
  const ask = await screen("Password: "); line.typed(1, "a", ask); line.typed(2, "b", ask); line.wrote(2);
  expect(line.change(ask, await screen("Password: ab"))).toBe("other");
});

it("forgets the letters after five minutes, and keeps no endless text", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const empty = `1\n${screenState(new Terminal({ cols: 30, rows: 5 }))}`;
  line.typed(1, "a", empty); vi.advanceTimersByTime(5 * 60_000 - 1); expect(line).toMatchObject({ letters: [{ letter: "a" }] });
  vi.advanceTimersByTime(1); expect(line).toMatchObject({ letters: [], marks: [] });
  for (let n = 1; n <= 1_001; n++) line.typed(n, "a", empty);
  expect(line).toMatchObject({ letters: [], marks: [] });
});

it("is sure again two letters after something else has changed", async () => {
  await typed(); const [other, d, de] = [await screen("new\r\n$ "), await screen("new\r\n$ d"), await screen("new\r\n$ de")];
  line.typed(4, "d", other); line.typed(5, "e", d); line.wrote(5); expect(line.change(d, de)).toBe("whole");
});

it("does not pass over a change that was there for one letter and went again", async () => {
  line.typed(1, "a", await screen("$ ")); line.typed(2, "b", await screen("$ a")); line.typed(3, "c", await screen("$ ab\r\nmenu\x1b[1;5H"));
  const seen = await screen("$ abc"); line.typed(4, "d", seen); line.wrote(4);
  expect(line.change(seen, await screen("$ abcd"))).toBe("other");
});

it("does not count a letter as its own that was seen but never written", async () => {
  const [empty, a, ab] = [await screen("$ "), await screen("$ a"), await screen("$ ab")];
  line.typed(1, "a", empty); line.typed(2, "b", a); line.typed(3, "c", ab); line.endsAt(1);
  line.typed(2, "x", ab); line.typed(3, "x", ab); line.wrote(3);
  expect(line.change(ab, await screen("$ abx"))).toBe("other");
});

it("counts anew when the numbers begin anew", async () => {
  await typed(); line.renew(); const empty = await screen("$ "), a = await screen("$ a");
  line.typed(1, "a", empty); line.typed(2, "b", a); expect(line.change(a, await screen("$ ab"))).toBe("part");
});

it("says nothing without a screen", async () => {
  const seen = await typed(); expect(line.change(null, seen)).toBe("other"); expect(line.change(seen, null)).toBe("other");
  line.typed(4, "d", null); expect(line).toMatchObject({ letters: [], marks: [] });
});

it("keeps only what is still needed", async () => {
  const seen = await screen("$ abc"); await typed(); line.typed(4, "d", seen); line.wrote(4);
  expect(line).toMatchObject({ letters: [{ letter: "d" }], marks: [] });
  line.typed(5, "\r", seen); expect(line).toMatchObject({ letters: [], marks: [] });
});
