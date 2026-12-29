import { defineConfig } from "vitest/config";
import path from "node:path";

/** Tells src/test-setup.ts of every part that is loaded late, see there. Every `import("…")` of a value counts, also with a comment or a new line in it; one of a type has `typeof` before or a name behind it. */
const lateParts = {
  name: "late-parts", enforce: "pre" as const,
  async transform(this: { resolve(name: string, from: string): Promise<{ id: string } | null> }, code: string, id: string) {
    const file = id.split("?")[0], isTest = /\.test\.tsx?$/.test(file);
    const src = path.resolve(__dirname, "src");
    if (!file.startsWith(src) || file === path.join(src, "test-setup.ts") || !code.includes("import(") && !isTest) return;
    const part = async (name: string) => JSON.stringify(path.relative(__dirname, (await this.resolve(name, file))?.id.split("?")[0] ?? name));
    let out = "", at = 0;
    for (const found of code.matchAll(/(?<!typeof\s+)\bimport\((?:\s|\/\*[\s\S]*?\*\/|\/\/.*\n)*(["'`])([^"'`$\n]+)\1[\s,]*\)(?!\s*\.\s*[A-Z])/g)) {
      out += `${code.slice(at, found.index)}latePart(${await part(found[2])}, ${isTest}, () => ${found[0]})`; at = found.index + found[0].length;
    }
    out += code.slice(at);
    // What a test replaces has no files to wait for.
    if (isTest) for (const [, , name] of code.matchAll(/\bvi\.(?:mock|doMock)\((["'])([^"'\n]+)\1/g)) out += `\nreplacedPart(${await part(name)});`;
    return out === code ? undefined : { code: out, map: null };
  },
};

export default defineConfig({
  plugins: [lateParts],
  oxc: {
    jsx: {
      runtime: "automatic",
    },
  },
  // A test of the Skills window loads the engine of the bridge while it runs.
  server: { fs: { allow: [path.resolve(__dirname, "..")] } },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    // Node 25 and later define their own localStorage, without a file an empty one, and vitest then leaves out jsdom's.
    execArgv: ["--no-experimental-webstorage"],
    setupFiles: ["src/test-setup.ts"],
    // Only ends a test that hangs. The slowest test needs about 2 s on an idle machine and over 5 s, the default limit,
    // on a busy one, where the whole suite took ten times longer.
    testTimeout: 20_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@ftown/protocol": path.resolve(__dirname, "../bridge/src/protocol"),
      "@security": path.resolve(__dirname, "../bridge/src/security"),
      "@hpke/core": path.resolve(__dirname, "./node_modules/@hpke/core/esm/mod.js"),
      "@hpke/common": path.resolve(__dirname, "./node_modules/@hpke/common/esm/mod.js"),
      "zod": path.resolve(__dirname, "./node_modules/zod/index.js"),
      "centrifuge": path.resolve(__dirname, "./node_modules/centrifuge/build/index.mjs"),
      "commander": path.resolve(__dirname, "./node_modules/commander/esm.mjs"),
    },
  },
});
