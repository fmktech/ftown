// Copies the ftown-tls WebAssembly build product into public/ after checking its SHA-256.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ui = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(ui, 'wasm/ftown-tls/dist');
const target = join(ui, 'public/workspace/ftown-tls.wasm');
const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
const artifacts = new Map();
for (const name of ['ftown-tls.wasm', 'ftown-tls.web.mjs', 'ftown-tls.node.mjs']) {
  const bytes = await readFile(join(dist, name));
  const expected = manifest.files[name];
  if (bytes.length !== expected?.bytes || createHash('sha256').update(bytes).digest('hex') !== expected.sha256)
    throw new Error(`ftown-tls artifact does not match the manifest: ${name}`);
  artifacts.set(name, bytes);
}
await mkdir(dirname(target), { recursive: true });
const temporary = `${target}.${process.pid}.tmp`;
await writeFile(temporary, artifacts.get('ftown-tls.wasm'));
await rename(temporary, target);
console.log(`sync-ftown-tls: copied to ${target}`);
