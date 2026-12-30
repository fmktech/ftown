import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const files = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter(name => /\.(tsx|css)$/.test(name) && !/\.test\.tsx$/.test(name))
  .map(name => ({ name, lines: readFileSync(path.join(root, name), "utf8").split("\n") }));
const places = (wanted: RegExp) => files.flatMap(({ name, lines }) => lines.flatMap((line, at) => wanted.test(line) ? [`${name}:${at + 1}`] : []));

describe("names of the colours", () => {
  it("reads the files of the page", () => {
    expect(files.map(({ name }) => name)).toEqual(expect.arrayContaining(["app/globals.css", "components/Terminal.tsx", "components/map/bars.css"]));
  });
  it("uses no colour of a ground for text: the ground of the page can be light", () => {
    expect(places(/text-\[(color:)?var\(--bg-|(^|[^\w-])color:\s*["'`]?var\(--bg-/)).toEqual([]);
  });
  it("gives the ground around a terminal its own colour", () => {
    expect(places(/var\(--terminal-ground\)/)).toEqual([expect.stringMatching(/^components\/Terminal\.tsx:/)]);
  });
  it("gives the text on the accent a value wherever the accent gets one", () => {
    for (const { name, lines } of files) {
      const text = lines.join("\n");
      if (/[\s;{]--accent:/.test(text)) for (const own of ["--on-accent:", "--on-error:"]) expect(text, `${own} in ${name}`).toContain(own);
    }
  });
});
