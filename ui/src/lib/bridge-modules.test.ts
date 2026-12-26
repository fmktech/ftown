import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

/** What a file loads when it runs; types are gone by then. */
const loads = (file: string) => [...readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)(?:([^;"']*?)\s+from\s+)?["']([^"']+)["']/gm)]
  .filter(([, names]) => !names || !/^\{[^}]*\}$/.test(names) || names.slice(1, -1).split(",").some(name => name.trim() && !name.trim().startsWith("type "))).map(([, , from]) => from);
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []);

it("the skill modules of the bridge that the page loads work in a browser", () => {
  const src = resolve(__dirname, ".."), bridge = resolve(src, "../../bridge/src"), wrong: string[] = [], seen = new Set<string>();
  const visit = (file: string, path: string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const from of loads(file)) {
      if (from.startsWith("node:")) wrong.push([...path, relative(bridge, file), from].join(" → "));
      else if (from.startsWith(".")) { const next = resolve(dirname(file), from.replace(/\.js$/, "") + ".ts"); if (existsSync(next)) visit(next, [...path, relative(bridge, file)]); }
    }
  };
  for (const file of files(src)) for (const from of loads(file)) if (/bridge\/src\/skill/.test(from)) visit(resolve(dirname(file), `${from}.ts`), [relative(src, file)]);
  expect(seen.size).toBeGreaterThan(2);
  expect(wrong).toEqual([]);
});
