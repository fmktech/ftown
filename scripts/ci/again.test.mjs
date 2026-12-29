import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = join(import.meta.dirname, '../..');
const PAUSES = ['5', '10', '20', '40', '60'];

/** Runs a command through again.sh with a `sleep` that only writes the pause down. */
async function again(t, command) {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-again-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pauses = join(dir, 'pauses');
  writeFileSync(pauses, '');
  writeFileSync(join(dir, 'sleep'), `#!/bin/sh\necho "$1" >> '${pauses}'\n`);
  chmodSync(join(dir, 'sleep'), 0o755);
  const child = spawn('bash', ['scripts/ci/again.sh', ...command], { cwd: root, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, npm_config_cache: join(dir, 'npm') } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { output += part; });
  const status = await new Promise(resolve => child.on('close', resolve));
  return { status, output, pauses: readFileSync(pauses, 'utf8').split('\n').filter(Boolean) };
}

/** Answers the first `refusals` requests with 502 and later ones with `then`. */
async function server(t, refusals, then) {
  const asked = [];
  const listening = createServer((request, response) => {
    asked.push(request.url);
    if (asked.length <= refusals) { response.writeHead(502).end(); return; }
    then(request, response);
  });
  await new Promise(resolve => listening.listen(0, '127.0.0.1', resolve));
  t.after(() => { listening.closeAllConnections(); listening.close(); });
  return { asked, address: `127.0.0.1:${listening.address().port}` };
}

test('a download goes on after a server has answered 502 twice', async t => {
  const { asked, address } = await server(t, 2, (_request, response) => response.end('the file'));
  const { status, output, pauses } = await again(t, ['curl', '--fail', '--silent', '--show-error', `http://${address}/file`]);
  assert.equal(status, 0);
  assert.match(output, /the file/);
  assert.equal(asked.length, 3);
  assert.deepEqual(pauses, PAUSES.slice(0, 2));
});

test('npm: a registry that has answered 502 twice is asked again', async t => {
  const { asked, address } = await server(t, 2, (_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name: 'some-package', 'dist-tags': { latest: '1.2.3' }, versions: { '1.2.3': { name: 'some-package', version: '1.2.3', dist: { tarball: `http://${address}/x.tgz` } } } }));
  });
  const { status, output, pauses } = await again(t, ['npm', 'view', 'some-package', 'version', '--registry', `http://${address}/`, '--fetch-retries=0']);
  assert.equal(status, 0, output);
  assert.match(output, /1\.2\.3/);
  // npm itself may ask more than once in one try.
  assert.equal(asked.length, 3);
  assert.equal(pauses[0], '5');
});

const docker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
test('Docker: a registry that has answered 502 twice is asked again, one that does not have the image is not', { skip: !docker && 'no Docker here' }, async t => {
  // Docker may ask more than once in one try, so the third try itself says that the server is well again.
  let well = false;
  const { address } = await server(t, 0, (request, response) => {
    if (request.url === '/well') { well = true; response.end(); return; }
    response.writeHead(well ? 404 : 502, { 'content-type': 'application/json' }).end(well ? '{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}' : '');
  });
  const dir = mkdtempSync(join(tmpdir(), 'ftown-pulls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { status, output, pauses } = await again(t, ['sh', '-c', `echo x >> '${dir}/tries'; [ "$(grep -c x '${dir}/tries')" -lt 3 ] || curl --silent http://${address}/well; docker pull --quiet '${address}/an/image@sha256:${'1'.repeat(64)}'`]);
  assert.notEqual(status, 0);
  assert.match(output, /502 Bad Gateway/);
  assert.deepEqual(pauses, PAUSES.slice(0, 2), output);
});

for (const [name, line] of [
  ['apt', 'E: Failed to fetch http://azure.archive.ubuntu.com/ubuntu/pool/main/t/tmux/tmux.deb  Connection timed out'],
  ['apt, lists', 'W: Some index files failed to download. They have been ignored, or old ones used instead.'],
  ['a name that is not found', 'curl: (6) Could not resolve host: nodejs.org'],
  ['npm, connection cut', 'npm error code ECONNRESET'],
  ['npm, server', 'npm error code E503'],
  ['Docker, connection ended', 'Error response from daemon: Get "https://registry-1.docker.io/v2/": EOF'],
  ['Docker, no answer', 'failed to do request: context deadline exceeded'],
  ['Docker, no way', 'dial tcp 203.0.113.7:443: connect: no route to host'],
  ['a server behind another one', 'curl: (22) The requested URL returned error: 522'],
  ['npm, no network', 'npm error code ENETUNREACH'],
  ['npm, no way', 'npm error code EHOSTUNREACH'],
  ['Node', 'TypeError: fetch failed'],
  ['apt, server', 'E: Unable to connect to azure.archive.ubuntu.com:http:'],
  ['Playwright', 'Error: Download failed: server returned code 502 body'],
]) test(`counts as an outage: ${name}`, async t => {
  const { status, pauses } = await again(t, ['sh', '-c', `echo '${line}' >&2; exit 7`]);
  assert.equal(status, 7);
  assert.deepEqual(pauses, PAUSES);
});

for (const line of ['npm error code ERESOLVE', 'npm error code EINTEGRITY', 'npm error code ETARGET', 'curl: (22) The requested URL returned error: 403', 'curl: (22) The requested URL returned error: 404', 'error TS2322: Type string is not assignable to type number', 'npm error 404 Not Found - GET https://registry.npmjs.org/no-such-package', 'built 502 modules'])
  test(`ends at once: ${line}`, async t => {
    const { status, pauses } = await again(t, ['sh', '-c', `echo '${line}'; exit 3`]);
    assert.equal(status, 3);
    assert.deepEqual(pauses, []);
  });

test('an outage that is long over does not count for a later error', async t => {
  const { status, pauses } = await again(t, ['sh', '-c', 'echo "502 Bad Gateway"; seq 100; echo wrong; exit 4']);
  assert.equal(status, 4);
  assert.deepEqual(pauses, []);
});

/** The commands of CI that fetch from outside. Each goes through again.sh. */
const FETCHES = /\b(npm (ci|install)|apt-get (update|install)|brew install|curl [^|]*https:|docker pull|docker (buildx )?build|docker compose (pull|build)|playwright install)\b/;
test('nothing in CI is fetched from outside with a single try', () => {
  const files = [...readdirSync(join(root, '.github/workflows')).map(name => `.github/workflows/${name}`), ...readdirSync(join(root, 'scripts/ci')).filter(name => name.endsWith('.sh')).map(name => `scripts/ci/${name}`), 'e2e/scripts/infra-up.sh'];
  const single = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').filter(line => !/^\s*(#|- name:)/.test(line) && FETCHES.test(line)
    && !/again\.sh|"\$\{?again(\[@\])?\}?"/.test(line) && !line.includes('docker build --pull=false')).map(line => `${file}: ${line.trim()}`));
  assert.deepEqual(single, []);
  assert.doesNotMatch(readFileSync(join(root, 'scripts/ci/run-job.sh'), 'utf8'), /compose up/);
});

test('the images of the browser tests are named with their digest', () => {
  const compose = readFileSync(join(root, 'e2e/docker-compose.yml'), 'utf8'), shim = readFileSync(join(root, 'e2e/neon-http-shim/Dockerfile'), 'utf8');
  const images = [...compose.matchAll(/^\s*image: (.*)$/gm), ...shim.matchAll(/^FROM (.*)$/gm)].map(match => match[1]);
  assert.equal(images.length, 3);
  for (const image of images) assert.match(image, /^[^@]+:[^@]+@sha256:[0-9a-f]{64}$/);
});
