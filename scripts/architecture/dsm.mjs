// Regenerate both views from the same tracked production source tree.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { groups, groupOf } from "./dsm-groups.mjs";
import { collectImports, collectRepositoryMatrix } from "./dsm-imports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const out = resolve(process.argv[2] ?? join(root, "docs/design"));
const revision = execFileSync(
  "git",
  [
    "log",
    "-1",
    "--first-parent",
    "--format=%H",
    "--",
    "bridge",
    "ui",
    "e2e",
    "chaos",
    "scripts",
    ":(exclude)scripts/architecture/**",
  ],
  {
    cwd: root,
    encoding: "utf8",
  },
).trim();
const runtime = JSON.parse(
  readFileSync(join(here, "dsm-runtime.json"), "utf8"),
);
const { files, edges, unresolved } = await collectImports(root);
if (unresolved.length)
  throw Error(
    "Unresolved internal dependencies: " + JSON.stringify(unresolved),
  );
const ids = new Map(groups.map((group, i) => [group.id, i]));
const indices = new Map(files.map((file, i) => [file, i]));
const owners = files.map((file) => {
  const index = ids.get(groupOf(file));
  if (index === undefined) throw Error("Unclassified source file: " + file);
  return index;
});
const matrix = groups.map(() => groups.map(() => 0));
const packed = edges.map(({ from, to, line, kind }) => {
  const a = indices.get(from),
    b = indices.get(to);
  if (
    a === undefined ||
    b === undefined ||
    !["value", "type"].includes(kind) ||
    !(line > 0)
  )
    throw Error("Invalid edge: " + from + " → " + to);
  matrix[owners[a]][owners[b]]++;
  return [a, b, line, kind === "type" ? 1 : 0];
});
const code = (i) => String(i + 1).padStart(2, "0");
const link = (file, line, sha = revision) =>
  "https://github.com/fmktech/ftown/blob/" +
  sha +
  "/" +
  file.split("/").map(encodeURIComponent).join("/") +
  (line ? "#L" + line : "");

// Kosaraju's two passes. Use value imports here so erased type references do not form cycles.
function cyclicComponents(size, pairs) {
  const forward = Array.from({ length: size }, () => new Set());
  const reverse = Array.from({ length: size }, () => new Set());
  for (const [a, b] of pairs) {
    forward[a].add(b);
    reverse[b].add(a);
  }
  const seen = new Set(),
    order = [];
  function visit(v, graph, collect) {
    if (seen.has(v)) return;
    seen.add(v);
    for (const next of graph[v]) visit(next, graph, collect);
    collect.push(v);
  }
  for (let v = 0; v < size; v++) visit(v, forward, order);
  seen.clear();
  const result = [];
  for (const v of order.reverse()) {
    const component = [];
    visit(v, reverse, component);
    if (component.length > 1) result.push(component.sort((a, b) => a - b));
  }
  return result.sort((a, b) => b.length - a.length || a[0] - b[0]);
}

const values = packed.filter((edge) => !edge[3]);
const cycles = cyclicComponents(files.length, values);
const moduleCycles = cyclicComponents(
  groups.length,
  values.map(([a, b]) => [owners[a], owners[b]]),
);
const counts = groups.map((_, i) => owners.filter((v) => v === i).length);
const cross = packed.filter(([a, b]) => owners[a] !== owners[b]).length;
const findings = [];
const crossPackage = packed.filter(
  ([a, b]) => files[a].split("/")[0] !== files[b].split("/")[0],
);
const webImportsBridge = crossPackage.filter(
  ([a, b]) => files[a].startsWith("ui/") && files[b].startsWith("bridge/"),
);
findings.push(
  `Across the web and bridge packages, ${webImportsBridge.length} file pairs point from ui/ into bridge/ (including ${webImportsBridge.filter((e) => e[3]).length} explicit type-only pairs). ${crossPackage.length - webImportsBridge.length} point from bridge/ into ui/.`,
);

const externalCells = matrix.flatMap((row, i) =>
  row.map((n, j) => ({ n, i, j })).filter((c) => c.i !== c.j && c.n),
);
const strongest = externalCells.sort((a, b) => b.n - a.n)[0];
if (strongest)
  findings.push(
    `${groups[strongest.i].label} → ${groups[strongest.j].label} is the largest cross-subsystem cell, with ${strongest.n} distinct file pairs.`,
  );
const usage = groups.map(
  (_, i) =>
    new Set(
      packed
        .filter(([a, b]) => owners[b] === i && owners[a] !== i)
        .map(([a]) => a),
    ).size,
);
const shared = usage.indexOf(Math.max(...usage));
findings.push(
  `${groups[shared].label} has the widest reach. ${usage[shared]} distinct files outside the subsystem import it.`,
);
findings.push(
  `Value imports form ${moduleCycles.length} multi-subsystem strongly connected component${moduleCycles.length === 1 ? "" : "s"} and ${cycles.length} multi-file strongly connected component${cycles.length === 1 ? "" : "s"}. A subsystem cycle can span different files on each side.`,
);
const scope =
  "Tracked production JavaScript and TypeScript in the bridge, browser and web API, shipped harness adapters and service worker. Counts cover literal imports, re-exports and require calls that resolve to another in-scope file. Computed module names, external packages, tests and chaos tooling, styles, schemas, shell scripts and deployment tooling are outside the production matrix. Unmarked imports used solely as TypeScript types are counted with value imports.";
const method =
  "Rows depend on columns. Each cell counts distinct ordered source-file pairs. Repeated imports of the same file count once. A pair is type-only when every reference is explicitly type-only. The diagonal counts pairs within the same subsystem. Zero means no detected direct import. The counts describe static dependencies.";
const repoMatrix = collectRepositoryMatrix(root);
if (repoMatrix.unresolved.length)
  throw Error(
    "Unresolved repository source imports: " +
      JSON.stringify(repoMatrix.unresolved),
  );
const repoScope = `Across product code, tests and tooling, ${repoMatrix.files.toLocaleString("en-US")} tracked JS/TS files have ${repoMatrix.edges.toLocaleString("en-US")} directed file pairs. The seven areas below include files with no incoming or outgoing imports. Generated outputs, declaration files and the matrix generator are excluded.`;
const manifest = {
  repoMatrix,
  repoScope,
  revision,
  groups,
  files,
  owners,
  edges: packed,
  runtime,
  findings,
  scope,
  method,
  cycles,
  moduleCycles,
};
const heatLegend = "File pairs per cell — · zero, 🟨 1, 🟧 2–4, 🟥 5–15, 🟪 16+.";
function markdownCell(count, diagonal) {
  if (!count) return "·";
  const square =
    count === 1 ? "🟨" : count <= 4 ? "🟧" : count <= 15 ? "🟥" : "🟪";
  return square + "\u00a0" + (diagonal ? `**${count}**` : count);
}
const lines = [
  "# FTown design structure matrix",
  "",
  `Source snapshot [${revision.slice(0, 8)}](https://github.com/fmktech/ftown/tree/${revision}). ${files.length} production source files, ${groups.length} subsystems and ${edges.length} direct file pairs, including ${cross} across subsystem boundaries. Of the ${edges.length} pairs, ${values.length} contain a value import and ${edges.length - values.length} are explicitly type-only.`,
  "",
  method,
  "",
  scope,
  "",
  "Open [the interactive matrix](./design-structure-matrix.html) in a browser or FTown preview to filter type-only dependencies and inspect the source for each cell. GitHub displays the HTML source.",
  "",
  "## Dependency matrix",
  "",
  heatLegend,
  "",
  "| Importing subsystem ↓ / imported subsystem → | " +
    groups.map((_, i) => code(i)).join(" | ") +
    " |",
  "|:---|" + groups.map(() => "---:").join("|") + "|",
  ...matrix.map(
    (row, i) =>
      "| " +
      code(i) +
      " " +
      groups[i].label +
      " | " +
      row.map((n, j) => markdownCell(n, i === j)).join(" | ") +
      " |",
  ),
  "",
  "## Reading the results",
  "",
  ...findings.map((f) => "- " + f),
  "",
  "Each set below contains files that can reach one another through value imports.",
  "",
  ...(cycles.length
    ? cycles.map(
        (c) =>
          "- " +
          c.map((i) => "[" + files[i] + "](" + link(files[i]) + ")").join(", "),
      )
    : ["No multi-file cycles detected."]),
  "",
  "## Subsystem boundaries",
  "",
  "| Subsystem | Files | Responsibility |",
  "|---|---:|---|",
  ...groups.map(
    (g, i) => `| ${code(i)} ${g.label} | ${counts[i]} | ${g.description} |`,
  ),
  "",
  "## Repository overview",
  "",
  repoScope,
  "",
  heatLegend,
  "",
  "| Importing area | Files | " + repoMatrix.labels.join(" | ") + " |",
  "|:---|---:|" + repoMatrix.labels.map(() => "---:").join("|") + "|",
  ...repoMatrix.matrix.map(
    (row, i) =>
      "| " +
      repoMatrix.labels[i] +
      " | " +
      repoMatrix.fileCounts[i] +
      " | " +
      row.map((n, j) => markdownCell(n, i === j)).join(" | ") +
      " |",
  ),
  "",
  "## Runtime connections",
  "",
  "These selected runtime interactions are verified separately from the import counts.",
  "",
  "| From | To | Interaction | Source |",
  "|---|---|---|---|",
  ...runtime.connections.map(
    (r) =>
      "| " +
      [
        r.from,
        r.to,
        r.via,
        r.evidence
          .map((e) => {
            const [path, line] = e.split(":");
            return (
              "[" +
              path.split("/").pop() +
              ":" +
              line +
              "](" +
              link(path, line, runtime.revision) +
              ")"
            );
          })
          .join(", "),
      ].join(" | ") +
      " |",
  ),
  "",
  "## Regenerate",
  "",
  "From the repository root, install the pinned parser and regenerate both views.",
  "",
  "```sh",
  "npm ci --prefix bridge --ignore-scripts",
  "node scripts/architecture/dsm.mjs",
  "```",
  "",
  "An optional directory argument selects where to write the HTML and Markdown. Subsystem assignments live in `scripts/architecture/dsm-groups.mjs`. Runtime citations are pinned to the revision at which they were reviewed.",
  "",
];
const template = readFileSync(join(here, "dsm-template.html"), "utf8");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "design-structure-matrix.md"), lines.join("\n"));
writeFileSync(
  join(out, "design-structure-matrix.html"),
  template.replace('"__DSM_DATA__"', () =>
    JSON.stringify(manifest).replaceAll("<", "\\u003c"),
  ),
);
console.log(
  `${files.length} files, ${edges.length} direct pairs, ${cross} cross-subsystem; wrote both matrices to ${out}`,
);
