import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

/** Pieces that every part may use and adapt. */
const SHARED = ["m2-body", "m2-button", "m2-icon", "m2-mark", "m2-panel"];

it("gives a class name to one part of the map only, or the rules of one reach the other", () => {
  const folder = "src/components/map", owners = new Map<string, Set<string>>();
  for (const file of readdirSync(folder).filter(name => name.endsWith(".css"))) {
    const css = readFileSync(`${folder}/${file}`, "utf8").replace(/\/\*[^]*?\*\//g, "");
    for (const [, selectors] of css.matchAll(/([^{}]+)\{/g)) for (const selector of selectors.split(","))
      for (const [, name] of selector.trim().split(/[\s>+~]+/).at(-1)!.matchAll(/\.(m2-[\w-]+)/g)) owners.set(name, (owners.get(name) ?? new Set()).add(file));
  }
  expect(owners.size).toBeGreaterThan(50);
  expect([...owners].filter(([name, files]) => files.size > 1 && !SHARED.includes(name)).map(([name, files]) => `${name}: ${[...files].join(", ")}`)).toEqual([]);
});
