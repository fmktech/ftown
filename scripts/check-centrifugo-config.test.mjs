import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assertCleanCheckconfigOutput, assertPingLongerThanPong, checkConfigurations, CONFIGURATIONS, IMAGE_REFERENCES, validateConfiguration } from './check-centrifugo-config.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = kind => JSON.parse(readFileSync(join(root, CONFIGURATIONS[kind]), 'utf8'));

test('all committed configs preserve the reviewed permissions/retention/boundaries and image pin', () => checkConfigurations(root));
test('E2E accepts its HTTPS fixture origin and rejects unexpected origins', () => {
  const config = load('e2e');
  assert.ok(config.client.allowed_origins.includes('https://localhost:8444'));
  validateConfiguration(config, 'e2e');
  config.client.allowed_origins.push('https://unexpected.example');
  assert.throws(() => validateConfiguration(config, 'e2e'));
});
test('the executed CI validator script and the README must retain the reviewed image', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-cf-pin-'));
  try {
    for (const file of [...Object.values(CONFIGURATIONS), ...IMAGE_REFERENCES, 'README.md']) {
      const dest = join(dir, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, file), dest);
    }
    checkConfigurations(dir);
    const script = join(dir, 'scripts/ci/validate-centrifugo.sh');
    const original = readFileSync(script, 'utf8');
    writeFileSync(script, original.replace(/centrifugo\/centrifugo:v6\.10\.2@sha256:[0-9a-f]{64}/, 'centrifugo/centrifugo:unreviewed'));
    assert.throws(() => checkConfigurations(dir), /scripts\/ci\/validate-centrifugo\.sh: patched image pin drifted/);
    writeFileSync(script, original);
    writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('centrifugo/centrifugo:v6.10.2', 'centrifugo/centrifugo:v5'));
    assert.throws(() => checkConfigurations(dir), /README\.md: another Centrifugo/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
for (const [name, change] of [
  ['unknown root key', c => { c.token_audience = 'ftown:centrifugo'; }],
  ['unknown nested key', c => { c.client.token.hmac_secret = 'typo'; }],
  ['missing audience', c => { delete c.client.token.audience; }],
  ['tokenless connections enabled', c => { c.client.allow_anonymous_connect_without_token = true; }],
  ['workspace client subscriptions enabled', c => { c.channel.namespaces.find(n => n.name === 'wsr').allow_subscribe_for_client = true; }],
  ['public health listener', c => { c.http_server.internal_address = '0.0.0.0'; }],
  ['API enabled', c => { c.http_api.disabled = false; }],
  ['missing namespace', c => { c.channel.namespaces.pop(); }],
  ['workspace channel grants bypassed', c => { c.channel.namespaces[0].allow_publish_for_client = true; }],
  ['workspace history enabled', c => { c.channel.namespaces[0].history_size = 10; }],
  ['account channel restored', c => { c.channel.namespaces.push({ name: 'bridges', allow_user_limited_channels: true }); }],
  ['an answer limit that ends slow lines', c => { c.client.ping_interval = '10s'; c.client.pong_timeout = '5s'; }],
  ['unnamespaced account subscriptions allowed', c => { c.channel.without_namespace.allow_user_limited_channels = true; }],
]) test(`rejects ${name}`, () => {
  const config = load('fly'); change(config);
  assert.throws(() => validateConfiguration(config, 'fly'));
});
test('a relay that people run themselves gives a slow line time for a write', () => {
  for (const kind of ['development', 'legacy']) {
    const config = load(kind); delete config.websocket.write_timeout;
    assert.throws(() => validateConfiguration(config, kind));
  }
});
test('the ping interval must be longer than the time for its answer', () => {
  assertPingLongerThanPong({ ping_interval: '25s', pong_timeout: '20s' });
  for (const ping_interval of ['10s', '20s']) assert.throws(() => assertPingLongerThanPong({ ping_interval, pong_timeout: '20s' }), /must be greater/);
});
test('unknown-key warnings fail even when upstream checkconfig exits successfully', () => {
  assertCleanCheckconfigOutput('config successfully validated');
  assert.throws(() => assertCleanCheckconfigOutput('WRN unknown key in config: token_audience'));
});

for (const [name, values, expected, status] of [
  ['legacy alias', { CENTRIFUGO_TOKEN_HMAC_SECRET_KEY: 'fixture-legacy' }, 'fixture-legacy', 0],
  ['native precedence', { CENTRIFUGO_TOKEN_HMAC_SECRET_KEY: 'fixture-legacy', CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY: 'fixture-native' }, 'fixture-native', 0],
  ['explicit empty native fails closed', { CENTRIFUGO_TOKEN_HMAC_SECRET_KEY: 'fixture-legacy', CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY: '' }, '', 1],
  ['missing secret fails closed', {}, '', 1],
]) test(`Fly entrypoint ${name} without secret output or arguments`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ftown-cf-alias-'));
  try {
    writeFileSync(join(dir, 'centrifugo'), `#!${process.execPath}\nconst assert=require('node:assert/strict');assert.equal(process.env.CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY,${JSON.stringify(expected)});assert.deepEqual(process.argv.slice(2),['-c','fixture.json']);console.log('alias verified');\n`, { mode: 0o755 });
    const result = spawnSync('/bin/sh', [join(root, 'centrifugo/entrypoint.sh'), '-c', 'fixture.json'], {
      env: { PATH: dir, ...values }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-legacy|fixture-native/);
    if (!status) assert.equal(result.stdout.trim(), 'alias verified');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
