// After `next build`: what Next puts into each function of the server, by its own list (*.nft.json). The host takes no function over 250 MB.
// A path in the server's code that Next can only read as a folder brings the whole folder along: the page once took the build's cache with it.
// The host keeps that cache between builds, so it is large there and small in CI. Therefore not one file of it is allowed.
// Usage: node scripts/function-size.mjs [build folder, .next if left out]
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const dir = resolve(process.argv[2] ?? ".next"), LIMIT = 25; // In MB of 1,000,000 bytes.
/** Of the build, but only for the build itself. What the browser loads is no part of a function either. */
const FOREIGN = /^(?:cache|diagnostics|standalone|static|types|trace[^/]*)(?:\/|$)/;
const server = join(dir, "server");
const lists = [...(existsSync(server) ? readdirSync(server, { recursive: true }) : []).map(name => join(server, name)), ...readdirSync(dir).map(name => join(dir, name))].filter(name => name.endsWith(".nft.json")).sort();
let wrong = false, largest = ["", 0];
const say = (good, text) => { console.log(`${good ? "ok   " : "WRONG"} ${text}`); if (!good) wrong = true; };
const size = file => { const found = statSync(file, { throwIfNoEntry: false }); return found?.isFile() ? found.size / 1e6 : 0; };

for (const list of lists) {
  const name = relative(dir, list).slice(0, -".nft.json".length);
  const files = [...new Set([list.slice(0, -".nft.json".length), ...JSON.parse(readFileSync(list, "utf8")).files.map(file => resolve(dirname(list), file))])];
  const foreign = files.map(file => relative(dir, file).split(sep).join("/")).filter(file => FOREIGN.test(file));
  const total = files.reduce((sum, file) => sum + size(file), 0);
  if (foreign.length) say(false, `${name} takes ${foreign.length} files along that only the build needs: ${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? " …" : ""}`);
  if (!list.startsWith(server + sep)) continue; // Next's own server, for who runs it without a host of functions.
  if (total > largest[1]) largest = [name, total];
  if (total > LIMIT) say(false, `${name} has ${total.toFixed(1)} MB in ${files.length} files, limit ${LIMIT}`);
}
// Without the page's list this check would see nothing.
say(lists.some(list => list === join(server, "app/workspace/connect/page.js.nft.json")), `${lists.length} lists of files, the one of /workspace/connect among them`);
if (!wrong) say(true, `no function takes files of the build along; the largest is ${largest[0]} with ${largest[1].toFixed(1)} MB, limit ${LIMIT}`);
process.exitCode = wrong ? 1 : 0;
