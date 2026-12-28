// After a build: what the browser loads before the first terminal screen, packed, and what the map adds later.
// Usage: node scripts/page-weight.mjs [build folder, .next if left out]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const dir = process.argv[2] ?? ".next";
/** In kB of 1000 bytes. A page over its limit: load the new part later, or raise the limit with the reason in the pull request. */
const LIMITS = { "/workspace/connect/page": 678, "/local/page": 574 }, MAP_LIMIT = 60;
const pages = JSON.parse(readFileSync(join(dir, "app-build-manifest.json"), "utf8")).pages;
const read = file => readFileSync(join(dir, file)), packed = file => gzipSync(read(file), { level: 9 }).length / 1000;
/** Every class name of the map begins with this. */
const ofMap = file => read(file).includes("m2-");
let wrong = false;
const say = (good, text) => { console.log(`${good ? "ok   " : "WRONG"} ${text}`); if (!good) wrong = true; };

const first = new Set();
for (const [page, limit] of Object.entries(LIMITS)) {
  if (!pages[page]) { say(false, `${page} is not in the build`); continue; }
  pages[page].forEach(file => first.add(file));
  const size = pages[page].reduce((sum, file) => sum + packed(file), 0);
  say(size <= limit, `${page} loads ${size.toFixed(1)} kB first, limit ${limit}`);
}
const map = ["static/chunks", "static/css"].flatMap(folder => readdirSync(join(dir, folder)).filter(name => /\.(js|css)$/.test(name)).map(name => `${folder}/${name}`)).filter(ofMap);
const early = map.filter(file => first.has(file)), size = map.reduce((sum, file) => sum + packed(file), 0);
say(early.length === 0, early.length ? `today's page loads code of the map: ${early.join(", ")}` : "today's page loads no code of the map");
say(map.length > 0 && size <= MAP_LIMIT, `the map loads ${size.toFixed(1)} kB later, limit ${MAP_LIMIT}`);
process.exitCode = wrong ? 1 : 0;
