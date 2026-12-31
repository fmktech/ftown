import { beforeEach, expect, it } from "vitest";
import { InputWriter } from "./input-writer";

const line = {}, answer = (n: number, more = {}) => ({ kind: "written" as const, sessionId: "s", writer: writer.name, a: 1, n, ...more });
let writer: InputWriter;
beforeEach(() => {
  writer = new InputWriter({ screen: () => "screen", place: () => 1, notWritten() {}, lost() {}, changed() {} });
  writer.attach(line); writer.written(line, answer(0), () => {}); writer.send(line, "a", true, 1);
  expect(letters()).toBe("a");
});
const letters = () => (writer.typedLine as unknown as { letters: Array<{ letter: string }> }).letters.map(({ letter }) => letter).join("");

// Text that was typed can be a password: it stays no longer than it is of use, and never where the computer does not say what it wrote.
it.each<[string, () => void]>([
  ["the terminal says something by itself", () => { writer.send(line, "\x1b[I", false, 2); }],
  ["the terminal leaves the page", () => { writer.dispose(); }],
  ["the person discards what is not confirmed", () => { writer.drop(); }],
  ["another page has told what was lost", () => { writer.renew(); }],
  ["the computer cannot number input", () => { writer.old(line); }],
  ["the computer does not know the writer any more", () => { writer.written(line, answer(0, { unknown: true }), () => {}); }],
  ["something goes out on another connection", () => { writer.send({}, "b", true, 1); }],
])("forgets the letters when %s", (_name, happens) => { happens(); expect(letters()).toBe(""); });

it("knows letters that wait for each other", () => {
  expect(writer.collect(line, "b", () => {})).toBe(true); expect(writer.addTo(line, "c", 100)).toBe(true); expect(letters()).toBe("abc");
});
