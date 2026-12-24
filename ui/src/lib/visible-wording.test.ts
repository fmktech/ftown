import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const SRC = join(__dirname, "..");
/** Text that says "bridge" and is not read by the user: logs (also the source of a learnt chain), SQL, scripts, and an error that is compared with the bridge's own. */
const NOT_SHOWN = [/^Bridge is starting$/, /^\[ledger\]/, /^INSERT INTO /, /notify\.sh/, /bridge-owner/, /^bridge $/];

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? files(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) && !/\.test\.|test-fixtures/.test(entry.name) ? [join(dir, entry.name)] : []);

/** Sentences and labels. A lone lower-case "bridge" is a code name. */
function visibleBridgeTexts(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const text = ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : "";
    if (/\bbridges?\b/i.test(text) && (ts.isJsxText(node) || /\s/.test(text) || /^Bridges?$/.test(text)) && !NOT_SHOWN.some(rule => rule.test(text))) {
      found.push(`${relative(SRC, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${text.trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("calls a computer a computer, not a bridge, in the text of the dashboard", () => {
  expect(files(SRC).flatMap(visibleBridgeTexts)).toEqual([]);
});
