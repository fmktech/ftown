// The map with invented agents as one HTML file: node scripts/map-preview.mjs out.html
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), out = path.resolve(process.argv[2] ?? "map-preview.html"), dir = await mkdtemp(path.join(tmpdir(), "map-preview-"));
try {
  await build({
    root, configFile: false, logLevel: "warn", publicDir: false, define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_SOLO": '""' },
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: { "@": path.join(root, "src"), "@ftown/protocol": path.join(root, "../bridge/src/protocol"), "@security": path.join(root, "../bridge/src/security") } },
    build: { outDir: dir, emptyOutDir: true, cssCodeSplit: false, lib: { entry: path.join(root, "src/components/map/dev/preview.tsx"), formats: ["iife"], name: "preview", fileName: "map" } },
  });
  const files = await readdir(dir), read = end => Promise.all(files.filter(file => file.endsWith(end)).map(file => readFile(path.join(dir, file), "utf8"))).then(all => all.join("\n"));
  const css = (await read(".css")).replaceAll("</style", "<\\/style"), js = (await read(".js")).replaceAll("</script", "<\\/script");
  await writeFile(out, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Map 2</title><style>${css}</style></head><body><div id="map"></div><script>${js}</script></body></html>`);
  console.log(out);
} finally { await rm(dir, { recursive: true, force: true }); }
