// After a build: what the browser loads before the first terminal screen, packed, and what comes later: the map and the QR reader.
// Usage: node scripts/page-weight.mjs [build folder, .next if left out]
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const dir = process.argv[2] ?? ".next";
/** In kB of 1000 bytes. A page over its limit: load the new part later, or raise the limit with the reason in the pull request. */
const LIMITS = { "/workspace/connect/page": 600, "/local/page": 540 }, MAP_LIMIT = 60;
const pages = JSON.parse(readFileSync(join(dir, "app-build-manifest.json"), "utf8")).pages;
const read = file => readFileSync(join(dir, file)), packed = file => gzipSync(read(file), { level: 9 }).length / 1000;
/** Every class name of the map begins with "m2-". The colours "--m2-" belong to every window. */
const ofMap = file => /(?<![\w-])m2-[a-z]/.test(read(file));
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
const QR_READER = "invertFirst"; // A word that only jsqr has. Not found at all is a fault too: then this check would see nothing.
const reader = readdirSync(join(dir, "static/chunks"), { recursive: true }).map(name => `static/chunks/${name}`).filter(file => file.endsWith(".js") && read(file).includes(QR_READER));
say(reader.length > 0 && !reader.some(file => first.has(file)), reader.length ? `the QR reader is ${reader.some(file => first.has(file)) ? "on the first page" : "not on the first page"}` : `no file has the word ${QR_READER}, look for another one of jsqr`);
/** Words that only these parts have. They load after the first terminal. */
for (const [name, word] of Object.entries({ "the Skills page": "Show managed skills", "the model routing": "Close model routing", "the PR review": "pr-review-raw-notice", "Markdown": "https://github.com/markedjs/marked", "the project board": "project-workspace-identity" })) {
  const files = readdirSync(join(dir, "static/chunks"), { recursive: true }).map(file => `static/chunks/${file}`).filter(file => file.endsWith(".js") && read(file).includes(word));
  say(files.length > 0 && !files.some(file => first.has(file)), files.length ? `${name} is ${files.some(file => first.has(file)) ? "on the first page" : "not on the first page"}` : `no file has the words ${word}, look for other ones`);
  // Beside the terminal's line they must not ask with the priority of a click.
  const low = files.some(file => { const id = /^static\/chunks\/(\d+)[.-]/.exec(file)?.[1]; return id && [...first].some(page => page.endsWith(".js") && read(page).includes(`e(${id},"low")`)); });
  say(low, `${name} is ${low ? "" : "not "}fetched with low priority`);
}
/** Words that a package has once. Twice on one page: webpack has packed it in two forms, because two paths lead to it. */
const chunks = readdirSync(join(dir, "static/chunks"), { recursive: true }).map(file => `static/chunks/${file}`).filter(file => file.endsWith(".js"));
for (const [name, word] of Object.entries({ zod: '"$ZodDiscriminatedUnion"', react: ".useSyncExternalStore=", "react-dom": "rendererPackageName", xterm: "xterm-helper-textarea",
  centrifuge: "unsupported transport", marked: "https://github.com/markedjs/marked", uuid: "crypto.getRandomValues() not supported" })) {
  const times = file => read(file).toString().split(word).length - 1;
  if (!chunks.some(times)) { say(false, `no file has the words ${word}, look for other ones of ${name}`); continue; }
  const twice = Object.keys(LIMITS).filter(page => (pages[page] ?? []).filter(file => file.endsWith(".js")).reduce((sum, file) => sum + times(file), 0) > 1);
  say(!twice.length, `${name} is ${twice.length ? `twice on ${twice.join(" and ")}. An old build cache, or two paths to the package` : "on no page twice"}`);
}
const early = map.filter(file => first.has(file)), size = map.reduce((sum, file) => sum + packed(file), 0);
say(early.length === 0, early.length ? `today's page loads code of the map: ${early.join(", ")}` : "today's page loads no code of the map");
say(map.length > 0 && size <= MAP_LIMIT, `the map loads ${size.toFixed(1)} kB later, limit ${MAP_LIMIT}`);
/** The page names its scripts and styles with the SHA-256 of each (src/lib/build-files.ts). Without the list all works, only every update loads everything again. */
const html = readFileSync(join(dir, "server/app/workspace/connect.html"), "utf8"), words = (/<meta name="ftown-workspace-files" content="([^"]*)"/.exec(html)?.[1] ?? "").split(" ");
const listed = new Map(words.flatMap((name, at) => at % 2 ? [] : [[`static/${name}`, words[at + 1]]]));
const sum = file => { try { return createHash("sha256").update(read(file)).digest("base64"); } catch { return "no such file"; } };
const needed = [...new Set([...html.matchAll(/_next\/(static\/(?:chunks|css)\/[^"'?\\\s]+\.(?:js|css))/g)].map(found => found[1]).concat(map))];
const missing = needed.filter(file => !listed.has(file)), other = [...listed].filter(([file, hash]) => sum(file) !== hash).map(([file]) => file);
say(needed.length > map.length && !missing.length && !other.length, missing.length ? `the page's list of its files misses ${missing.join(", ")}` : other.length ? `the page's list has another SHA-256 than the file: ${other.join(", ")}` : `the page lists its ${listed.size} files with the right SHA-256`);
/** A style file that comes late stops the whole page while it hangs, unless its loader puts it beside the page (src/lib/late-styles.ts). */
const styled = Object.entries(JSON.parse(readFileSync(join(dir, "react-loadable-manifest.json"), "utf8"))).filter(([, part]) => part.files.some(file => file.endsWith(".css"))).map(([name]) => name);
const holding = styled.filter(name => { try { return !readFileSync(new URL(`../src/${name.split(" -> ")[0]}`, import.meta.url), "utf8").includes("withStyles(() => import("); } catch { return true; } });
say(styled.length > 0 && !holding.length, holding.length ? `a late style file would hold up the whole page: ${holding.join(", ")}` : `${styled.length} late part${styled.length === 1 ? "" : "s"} with styles, beside the page`);
/** The Skills page, the PR review and the model routing open without waiting for a style file: what has one is a part of its own, as the board. */
const plain = Object.entries(JSON.parse(readFileSync(join(dir, "react-loadable-manifest.json"), "utf8"))).filter(([name]) => name.endsWith(" -> @/components/management")).flatMap(([, part]) => part.files);
say(plain.length > 0 && !plain.some(file => file.endsWith(".css")), plain.length ? `the part with the Skills page brings ${plain.some(file => file.endsWith(".css")) ? "a style file, and waits for it" : "no style file"}` : "the part with the Skills page is not in the build");
const asks = readdirSync(join(dir, "static/chunks")).some(file => /^webpack-.*\.js$/.test(file) && read(`static/chunks/${file}`).includes('"function"==typeof _N_E_STYLE_LOAD'));
say(asks, asks ? "Next still asks for the function that late-styles.ts replaces" : "Next loads late styles in another way now: look at src/lib/late-styles.ts again");
/** What the worker saves so that the map opens without internet: all that its import loads and nothing else. */
const extra = (/<meta name="ftown-workspace-map" content="([^"]*)"/.exec(html)?.[1] ?? "").split(" ").filter(Boolean).map(name => `static/${name}`);
const loadable = Object.entries(JSON.parse(readFileSync(join(dir, "react-loadable-manifest.json"), "utf8"))).filter(([name]) => name.endsWith(" -> @/components/map")).flatMap(([, part]) => part.files);
const lost = [...new Set([...loadable, ...map])].filter(file => !extra.includes(file)), foreign = extra.filter(file => !loadable.includes(file)), unsummed = extra.filter(file => !listed.has(file));
say(extra.length > 0 && !lost.length && !foreign.length && !unsummed.length, `the page names ${extra.length} files of the map to save${lost.length ? `, but not ${lost.join(", ")}` : ""}${foreign.length ? `, and wrongly ${foreign.join(", ")}` : ""}${unsummed.length ? `, without a SHA-256: ${unsummed.join(", ")}` : ""}`);
process.exitCode = wrong ? 1 : 0;
