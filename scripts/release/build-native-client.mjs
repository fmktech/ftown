#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bridge = fileURLToPath(new URL('../../bridge/', import.meta.url));
const esbuild = createRequire(join(bridge, 'package.json'))('esbuild');

async function notices(inputs) {
  const packages = new Set();
  for (const path of inputs) {
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path);
    if (match) packages.add(match[1]);
  }
  const parts = [];
  for (const [label, file] of [['FTown', join(bridge, '..', 'LICENSE')], ['Node.js and its bundled dependencies', resolve(dirname(process.execPath), '..', 'LICENSE')]]) {
    parts.push(label + '\n' + await readFile(file, 'utf8'));
  }
  for (const name of [...packages].sort()) {
    const dir = join(bridge, 'node_modules', name);
    let content;
    for (const filename of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE-MIT']) {
      try { content = await readFile(join(dir, filename), 'utf8'); break; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    if (!content) throw new Error('Missing redistribution notice for ' + name);
    parts.push(name + '\n' + content);
  }
  return parts.join('\n\n');
}

async function build([revisionArg, outputDir, ...extra]) {
  if (!/^[1-9]\d{0,14}$/.test(revisionArg) || !outputDir || extra.length)
    throw new Error('Usage: node build-native-client.mjs <release-revision> <output-directory>');
  if (!['linux', 'darwin'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch))
    throw new Error('Build the client on its target Linux or macOS platform');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 26 || (major === 26 && minor < 12)) throw new Error('Build with the trusted Node 26.13.1 release runtime');
  const out = resolve(outputDir);
  await mkdir(out, { recursive: true });
  const stage = await mkdtemp(join(out, '.native-build-'));
  const filename = 'ftown-native-' + process.platform + '-' + process.arch + '-r' + revisionArg;
  try {
    const code = `import { getAsset } from 'node:sea';
import { runNativeClient } from './dist/workspace/native-client-cli.js';
const args = process.argv.slice(2);
if (args[0] === '--licenses') process.stdout.write(getAsset('licenses.txt', 'utf8'));
else if (args[0] === 'client') runNativeClient(args.slice(1)).then(code => { process.exitCode = code; });
else { console.error('Usage: ftown client <enroll|status|dashboard> [options]'); process.exitCode = args[0] === '--help' ? 0 : 1; }`;
    const bundle = await esbuild.build({ absWorkingDir: bridge, stdin: { contents: code, sourcefile: 'native-client-entry.js', resolveDir: bridge },
      bundle: true, platform: 'node', format: 'cjs', target: 'node26', write: false, metafile: true, logLevel: 'silent' });
    const imports = Object.values(bundle.metafile.outputs).flatMap(o => o.imports);
    if (imports.some(entry => !entry.external || !isBuiltin(entry.path))) throw new Error('Native client has unbundled runtime dependencies');
    await writeFile(join(stage, 'client.cjs'), bundle.outputFiles[0].contents);
    await writeFile(join(stage, 'licenses.txt'), await notices(Object.keys(bundle.metafile.inputs)));
    await writeFile(join(stage, 'sea.json'), JSON.stringify({ main: 'client.cjs', mainFormat: 'commonjs', output: 'ftown', disableExperimentalSEAWarning: true,
      execArgvExtension: 'none', useCodeCache: false, useSnapshot: false, assets: { 'licenses.txt': 'licenses.txt' } }));
    execFileSync(process.execPath, ['--build-sea=sea.json'], { cwd: stage, stdio: 'inherit' });
    const executable = join(stage, 'ftown');
    if (process.platform === 'darwin') execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', executable]);
    await chmod(executable, 0o755);
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(executable)) hash.update(chunk);
    const manifest = { format: 1, platform: process.platform, arch: process.arch, revision: Number(revisionArg), filename,
      bytes: (await stat(executable)).size, sha512: hash.digest('hex') };
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest) + '\n');
    await link(executable, join(out, filename));
    try { await copyFile(join(stage, 'manifest.json'), join(out, filename + '.json'), constants.COPYFILE_EXCL); }
    catch (error) { await rm(join(out, filename)); throw error; }
    console.log('Built ' + basename(filename));
  } finally { await rm(stage, { recursive: true, force: true }); }
}
build(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
