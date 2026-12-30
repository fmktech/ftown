// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { lookScript } from "@/lib/look-script";
import { onlyClassic } from "@/lib/map-loader";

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
    const used = places(/var\(--terminal-ground\)/);
    expect(used).not.toEqual([]);
    expect(used.filter(place => !place.startsWith("components/Terminal.tsx:"))).toEqual([]);
  });
  it("gives the text on the accent a value wherever the accent gets one", () => {
    for (const { name, lines } of files) {
      const text = lines.join("\n");
      if (/[\s;{]--accent:/.test(text)) for (const own of ["--on-accent:", "--on-error:"]) expect(text, `${own} in ${name}`).toContain(own);
    }
  });
});

const look = readFileSync(path.join(root, "app/look.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const valuesOf = (start: string) => {
  const at = look.indexOf(start); expect(at, start).toBeGreaterThanOrEqual(0);
  const open = look.indexOf("{", at + start.length - 1), block = look.slice(open + 1, look.indexOf("}", open));
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
};
const light = valuesOf(":root {"), dark = valuesOf(':root[data-look="dark"] {'), device = valuesOf(':root:not([data-look="light"]) {');
const bright = (hex: string) => {
  const full = hex.length === 4 ? [...hex.slice(1)].map(x => x + x).join("") : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [low, high] = [bright(a), bright(b)].sort((x, y) => x - y); return (high + 0.05) / (low + 0.05); };

describe("light and dark", () => {
  it("has the same names in both, and the same dark values for the attribute and for the device", () => {
    expect(Object.keys(dark)).toEqual(Object.keys(light));
    expect(device).toEqual(dark);
  });
  it.each([["light", light], ["dark", dark]])("%s: text can be read on every ground, and a field and an icon can be seen", (_name, values) => {
    const grounds = ["--m2-card", "--m2-hover", "--m2-paper"];
    const text = ["--m2-ink", "--m2-muted", "--m2-red", "--m2-green", "--m2-blue", "--look-amber", "--pr-merged"];
    for (const ground of grounds) for (const name of text) expect(contrast(values[name], values[ground]), `${name} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    for (const ground of ["--m2-card", "--m2-paper"]) expect(contrast(values["--look-edge"], values[ground]), `edge on ${ground}`).toBeGreaterThanOrEqual(3);
    for (const name of Object.keys(values).filter(name => /^--(shell|harness)-/.test(name))) expect(contrast(values[name], values["--m2-card"]), name).toBeGreaterThanOrEqual(3);
  });
  it("has no fixed colour elsewhere, but for these", () => {
    const allowed: Record<string, string> = {
      "app/look.css": "the values themselves",
      "components/Terminal.tsx": "the terminal's own colours",
      "app/layout.tsx": "the bar of the phone's browser, dark as the clock strip",
      "app/workspace/connect/QrScanner.tsx": "white words on the picture of the camera",
      "components/TodayHeader.tsx": "the sign of ftown",
      "components/map/map.css": "the colours of the projects",
      "components/map/stage.css": "on a project's colour, and around a terminal", "components/map/tiles.css": "on a project's colour", "components/map/glance.css": "the edge of a yellow paper", "components/map/surface.css": "the line to a yellow paper",
    };
    const colour = /#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d|(?<![\w-])(?:text|bg|border(?:-[trbl])?)-(?:white|black|red|amber|yellow|green|emerald|blue|sky|zinc|gray|slate|neutral)(?:-\d+)?\b/g;
    // Shadows and the veil behind a window are black in both looks. So are the lines of a terminal's glass.
    const black = /^(#000[0-9a-f]?|rgba\(\s*0|bg-black)$/;
    const found = files.filter(({ name }) => !(name in allowed) && !name.includes("/dev/")).flatMap(({ name, lines }) =>
      lines.flatMap((line, at) => [...line.replace(/\/\*.*?\*\/|\{?\/\*.*|^\s*(\*|\/\/).*|&#\d+;/g, "").matchAll(colour)].filter(([word]) => !black.test(word)).map(([word]) => `${name}:${at + 1} ${word}`)));
    expect(found).toEqual([]);
  });
  it("lets the ground of the map be seen behind a whole page", () => {
    const pages = files.flatMap(({ name, lines }) => lines.filter(line => /className="[^"]*min-h-dvh/.test(line)).map(line => `${name} ${line.match(/min-h-dvh[^"]*/)![0]}`));
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.filter(page => /bg-\[/.test(page))).toEqual([]);
    for (const [name, rule] of [["project-workspace.css", ".project-workspace"], ["ProjectDiscussion.css", ".discussion-layout"]]) {
      const css = files.find(file => file.name === `components/${name}`)!.lines.join("\n");
      expect(css.slice(css.indexOf(`${rule} {`)).split("}")[0], rule).toContain("background: var(--bg-void);");
    }
  });
  it("draws the edge of a field so that it can be seen", () => {
    // The rule for all fields in look.css is weaker than a rule with a class.
    const css = files.find(file => file.name === "app/globals.css")!.lines.join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const fields = [...css.matchAll(/([^{}]*(?:select|textarea|input(?!\[type=(?:checkbox|radio)))[^{}]*)\{([^}]*)\}/g)].filter(([, , body]) => /border(-color)?:\s*[^;]*var\(/.test(body));
    expect(fields.length).toBeGreaterThan(1);
    expect(fields.filter(([, , body]) => /border(-color)?:[^;]*var\(--border-(subtle|muted|default)\)/.test(body)).map(([, name]) => name.trim())).toEqual([]);
  });
  it("shows a page of an agent on white, whatever the look", () => {
    expect(readFileSync(path.join(root, "app/globals.css"), "utf8")).toMatch(/\.session-preview-content iframe \{[^}]*background: white;/);
  });
  it("names no class of the map in the styles that every page loads: they would count as the map's own", () => {
    expect(places(/(?<![\w-])m2-[a-z]/).filter(place => /^app\/|^components\/[^/]*\.css:/.test(place))).toEqual([]);
  });
  it("is decided in one file", () => {
    expect(places(/prefers-color-scheme|data-look|--m2-(ink|card|paper):/).filter(place => !place.startsWith("app/look.css:"))).toEqual([]);
  });
});

describe("rules that need every name", () => {
  const rule = (selector: string) => { const at = look.indexOf(`\n${selector} {`); expect(at, selector).toBeGreaterThan(0); return look.slice(at, look.indexOf("}", at)); };
  const terminal = files.find(file => file.name === "components/Terminal.tsx")!.lines.join("\n"), css = files.find(file => file.name === "app/globals.css")!.lines.join("\n");
  it("gives what stands on a terminal's ground its own dark values", () => {
    const from = terminal.indexOf("on-terminal"); expect(from).toBeGreaterThan(0);
    // All that the terminal shows below its header, and the plain button that stands there.
    const buttons = [...css.matchAll(/\n\.btn-ghost[^{,]*\{[^}]*\}/g)].map(([text]) => text).join(), colours = /var\((--(?:bg|border|text|accent|on|status|look|m2)-?[\w-]*)/g;
    const used = new Set([...`${terminal.slice(from)}${buttons}var(--border-muted)`.matchAll(colours)].map(([, name]) => name));
    expect(used.size).toBeGreaterThan(5);
    const own = rule(".on-terminal"); expect(own).toContain("color-scheme: dark;");
    expect([...used].filter(name => !new RegExp(`${name}: #`).test(own))).toEqual([]);
  });
  it("gives every kind of field an edge that can be seen", () => {
    for (const kind of ['input:not([type="checkbox"], [type="radio"])', "select", "textarea"]) expect(look).toMatch(new RegExp(`(^|[\\n,] ?)${kind.replace(/[[\]().*]/g, "\\$&")}(,[^{}]*)? \\{ border-color: var\\(--look-edge\\); \\}`));
  });
  it("makes the fields of windows and of the board high enough for a finger, and not those beside a terminal", () => {
    const [, media] = look.match(/@media \(max-width: 767px\), \(pointer: coarse\) \{\s*([^{}]*\{[^{}]*\})/)!;
    expect(media).toMatch(/^:is\(dialog, \.window, \.ticket-board\) :is\(input:not\(\[type="checkbox"\], \[type="radio"\]\), select, textarea\) \{ min-height: 44px; \}$/);
    expect(files.find(file => file.name === "components/map/bars.css")!.lines.join("\n")).toMatch(/\(pointer: coarse\) \{ \.m2 \.m2-panel :is\(input[^{]*, select, textarea\) \{ min-height: 44px; \} \}/);
    const board = files.find(file => file.name === "components/project-workspace.css")!.lines.join("\n");
    for (const rule of [".project-workspace-tabs button {", "  .project-header-action {"]) expect(board.slice(board.lastIndexOf(rule)).split("}")[0], rule).toContain("min-height: 2.75rem;");
  });
  it("keeps the buttons around a terminal small, so that it loses no row", () => {
    expect(terminal).toMatch(/className="small-buttons [^"]*"\s+style=\{\{ background: "var\(--terminal-ground\)"/);
    expect(look).toMatch(/\.small-buttons \{ --button-text: 400 11px\/1\.5 [^;]+; --button-room: 5px 10px; --button-corner: 6px; --button-edge: 1px; \}/);
  });
});

describe("the script in the head", () => {
  it("stands in the head of every page", () => {
    const layout = files.find(file => file.name === "app/layout.tsx")!.lines.join("\n"), head = layout.slice(layout.indexOf("<head>"), layout.indexOf("</head>"));
    expect(head).toMatch(/<script[^>]*dangerouslySetInnerHTML=\{\{ __html: [^}]*lookScript\(/);
  });
  const WORD = "ftown:map2:";
  beforeEach(() => { localStorage.clear(); delete document.documentElement.dataset.look; });
  it.each<[string, Record<string, string>, boolean]>([
    ["nothing known", {}, false],
    ["only the other page, by hand", { [`${WORD}a`]: "false" }, true],
    ["the map, by hand", { [`${WORD}a`]: "true" }, false],
    ["the map as first page", { [`${WORD}a`]: "default" }, false],
    ["the map failed in this build", { [`${WORD}a`]: "failed:" }, true],
    ["the map failed in another build", { [`${WORD}a`]: "failed:other" }, false],
    ["left in an older release", { [`${WORD}a:camera`]: "{}" }, true],
    ["one of each", { [`${WORD}a`]: "false", [`${WORD}b`]: "true" }, false],
    ["both the other page", { [`${WORD}a`]: "false", [`${WORD}a:seen`]: "[]", [`${WORD}b:digests`]: "{}" }, true],
  ])("%s: says the same as the page", (_name, stored, classic) => {
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
    window.eval(lookScript(process.env.FTOWN_UI_BUILD_ID ?? ""));
    expect(document.documentElement.dataset.look).toBe(classic ? "dark" : undefined);
    expect(onlyClassic()).toBe(classic);
  });
});
