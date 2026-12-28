// Real-browser checks for ui/src/lib/pq (run by hand, not part of `vitest run`).
//   node scripts/pq-browser-test.mjs --browser chromium|webkit [--executable <path>] [--profile <dir>]
// Playwright comes from the repository's e2e package (run `npm ci` in e2e/); FTOWN_PLAYWRIGHT overrides the entry module.
import { createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const ui = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(ui, '..');
const { values: args } = parseArgs({ options: { browser: { type: 'string', default: 'chromium' }, executable: { type: 'string' }, profile: { type: 'string' } } });
if (!['chromium', 'webkit'].includes(args.browser)) throw new Error('--browser must be chromium or webkit');
const cache = process.env.FTOWN_PQ_TEST_CACHE ?? join(homedir(), '.cache/ftown-pq-build/pq-browser-test');
const profile = resolve(args.profile ?? join(cache, `profile-${args.browser}-${Date.now()}`));
const playwright = await import(pathToFileURL(process.env.FTOWN_PLAYWRIGHT ?? createRequire(join(repo, 'e2e/package.json')).resolve('playwright')).href);
const esbuild = createRequire(join(repo, 'bridge/package.json'))('esbuild');

const alias = { '@security': join(repo, 'bridge/src/security'), '@': join(ui, 'src'), zod: join(ui, 'node_modules/zod/index.js') };
const harness = await esbuild.build({ entryPoints: [join(ui, 'src/lib/pq/browser-harness.ts')], bundle: true, format: 'esm', platform: 'browser',
  target: 'es2022', write: false, alias, logLevel: 'error' });
await mkdir(cache, { recursive: true });
const fixturesFile = join(cache, `fixtures-${randomUUID()}.mjs`);
await esbuild.build({ entryPoints: [join(ui, 'src/lib/pq/test-fixtures.ts')], bundle: true, format: 'esm', platform: 'node', target: 'node22',
  outfile: fixturesFile, alias, logLevel: 'error' });
const { rosterFixtures } = await import(pathToFileURL(fixturesFile).href);
await rm(fixturesFile);
const script = harness.outputFiles[0].contents;
const wasm = await readFile(join(ui, 'wasm/ftown-tls/dist/ftown-tls.wasm'));

let wasmMissing = false;
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  res.setHeader('cache-control', 'no-store');
  if (path === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>pq</title><script type="module" src="/harness.js"></script>'); }
  else if (path === '/harness.js') { res.setHeader('content-type', 'text/javascript'); res.end(script); }
  else if (path === '/workspace/ftown-tls.wasm' && !wasmMissing) { res.setHeader('content-type', 'application/wasm'); res.end(wasm); }
  else { res.statusCode = 404; res.end('not found'); }
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const origin = `http://127.0.0.1:${server.address().port}`;

const results = [];
const record = (check, pass, detail) => { results.push({ check, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${check}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`); };
const workspace = () => randomBytes(32).toString('base64url');
const nodeVerify = (spki, message, signature) =>
  verify(null, message, createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' }), Buffer.from(signature, 'base64url'));

const launcher = playwright[args.browser] ?? playwright.default?.[args.browser];
let context;
async function launch() {
  context = await launcher.launchPersistentContext(profile, { headless: true, ...(args.executable ? { executablePath: args.executable } : {}) });
  return context;
}
async function close() { await context?.close(); context = undefined; }

/** Opens the harness. `standalone` emulates an installed app before any page script runs. */
async function page(standalone = false) {
  const p = await context.newPage();
  const notes = [];
  if (args.browser === 'chromium') {
    const cdp = await context.newCDPSession(p);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true } });
    notes.push('CDP virtual platform authenticator');
    if (standalone) {
      // Chromium accepts this call but (observed with 149 and 158) ignores the display-mode feature; the
      // page then checks matchMedia and falls back to an init-script override of the display-mode query.
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'display-mode', value: 'standalone' }] });
      await p.addInitScript(() => {
        if (matchMedia('(display-mode: standalone)').matches) return;
        const original = window.matchMedia.bind(window);
        window.matchMedia = query => query.replace(/\s/g, '') === '(display-mode:standalone)'
          ? { matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }
          : original(query);
      });
      notes.push('CDP display-mode: standalone requested; init-script matchMedia override applied if CDP was ignored');
    }
  } else if (standalone) {
    // Playwright cannot emulate display-mode in WebKit; use the iOS home-screen signal instead.
    await p.addInitScript(() => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true }));
    notes.push('init script navigator.standalone = true (no display-mode emulation in WebKit)');
  }
  await p.goto(origin);
  await p.waitForFunction(() => !!globalThis.__pq);
  p.notes = notes;
  return p;
}
const call = (p, method, ...values) => p.evaluate(([m, v]) => globalThis.__pq[m](...v), [method, values]);

const label = `${args.browser} test`;
const ws = { main: workspace(), donor: workspace(), race: workspace(), app: workspace() };
let backend;
try {
  console.log(`browser=${args.browser} executable=${args.executable ?? '(playwright bundled)'} profile=${profile} origin=${origin}`);

  // 9 first: the page has not loaded the module yet, so the 404 is the first load.
  await launch();
  console.log('version', context.browser()?.version() ?? '(persistent context: version via page)', await (await context.newPage()).evaluate(() => navigator.userAgent));
  {
    const p = await page();
    wasmMissing = true;
    const missing = await call(p, 'wasm');
    wasmMissing = false;
    const retry = await call(p, 'wasm');
    record('9 wasm 404 then retry', !missing.ok && /HTTP 404/.test(missing.error) && retry.ok, { missing, retry });
    await p.close();
  }

  // 1
  const p1 = await page();
  const caps = await call(p1, 'capabilities');
  backend = caps.capabilities.nativeMlDsa87.ok ? 'native' : 'wrapped';
  record('1 capabilities', caps.capabilities.appContext === 'browser', { ...caps, notes: p1.notes, backendUsed: backend });

  // 2
  const created = await call(p1, 'create', ws.main, label, backend);
  const message = randomBytes(64);
  const signed = await call(p1, 'sign', ws.main, message.toString('base64url'));
  record('2 create + sign + Node verify', created.created && signed.publicKey === created.publicKey && signed.keyProtection === backend
    && Buffer.from(signed.signature, 'base64url').length === 4627 && nodeVerify(signed.publicKey, message, signed.signature)
    && !nodeVerify(signed.publicKey, randomBytes(64), signed.signature), { backend: created.backend, persisted: created.persisted, keyProtection: signed.keyProtection });

  // 9b: a fresh page whose module does not arrive must not call the stored device invalid.
  {
    const p = await page();
    wasmMissing = true;
    const missing = await p.evaluate(() => globalThis.__pq.list().then(list => ({ list }), error => ({ error: error.name })));
    wasmMissing = false;
    const retry = await call(p, 'list');
    record('9b wasm 404 with a stored device', (backend === 'native' || missing.error === 'WasmLoadError') && retry.some(d => d.workspaceId === ws.main && d.ok), { missing, retry: retry.length });
    await p.close();
  }

  // 3
  const exports = await call(p1, 'exportChecks', ws.main);
  const nonExtractable = exports.endpointExtractable === false && exports.endpointPkcs8 && exports.endpointJwk && (backend === 'native'
    ? exports.signingExtractable === false && exports.signing_pkcs8 && exports['signing_raw-seed'] && exports.signing_jwk
    : exports.wrappingExtractable === false && exports.wrapping_raw && exports.wrapping_jwk && exports.plaintextSeedInRecord === false
      && JSON.stringify(exports.rawSigningFields) === JSON.stringify(['backend', 'iv', 'sealedSeed', 'wrappingKey']));
  record('3 private keys not exportable', !!nonExtractable, exports);

  // 5
  const p2 = await page();
  const startAt = await p1.evaluate(() => Date.now() + 500);
  const race = await Promise.all([call(p1, 'ensure', ws.race, 'tab A', backend, startAt), call(p2, 'ensure', ws.race, 'tab B', backend, startAt)]);
  const after = await Promise.all([call(p1, 'load', ws.race), call(p2, 'load', ws.race)]);
  record('5 racing tabs converge', race[0].publicKey && race[0].publicKey === race[1].publicKey && after.every(d => d?.publicKey === race[0].publicKey),
    race.map(r => r.outcome));
  await p2.close();

  // 6 (first half)
  await call(p1, 'create', ws.donor, label, backend);
  await call(p1, 'create', ws.app, label, backend);
  const sp = await page(true);
  const spContext = await call(sp, 'appContext');
  const spCaps = await call(sp, 'capabilities');
  const spBefore = await call(sp, 'load', ws.app);
  const spCreated = await call(sp, 'create', ws.app, `${label} app`, backend);
  const browserApp = await call(p1, 'load', ws.app);
  record('6a standalone context separated', spContext === 'standalone' && spBefore === null && spCreated.appContext === 'standalone'
    && spCreated.publicKey !== browserApp.publicKey && spCreated.memberId !== browserApp.memberId,
  { notes: sp.notes, spContext, displayModeStandalone: spCaps.displayModeStandalone, navigatorStandalone: spCaps.navigatorStandalone,
    standaloneSawDevice: spBefore !== null, differentKey: spCreated.publicKey !== browserApp.publicKey,
    standaloneList: (await call(sp, 'list')).map(d => d.workspaceId === ws.app) });

  // 8
  const tampering = [];
  for (const kind of ['swap-public-key', 'extractable-endpoint', 'extractable-signing']) tampering.push(await call(p1, 'tamper', ws.main, kind, ws.donor));
  record('8 tampering fails closed', tampering.every(t => (t.skipped || t.outcome.startsWith('rejected:')) && (t.skipped || t.restoredLoads)), tampering);

  // R: verified roster store
  const fixtures = await rosterFixtures();
  const roster = await call(p1, 'roster', fixtures, label, backend);
  const steps = Object.fromEntries(roster);
  const quarantined = v => typeof v === 'string' && v.includes('RosterQuarantinedError');
  record('R roster accept/quarantine', typeof steps['accept without device'] === 'string' && steps['accept without device'].includes('No workspace device')
    && JSON.stringify(steps['accept genesis']) === '[true,0]' && JSON.stringify(steps['accept revoked (extends)']) === '[true,1]'
    && JSON.stringify(steps['accept genesis again (older)']) === '[false,1]' && JSON.stringify(steps.load) === '[1,1,1]'
    && quarantined(steps['accept conflicting']) && quarantined(steps['load after conflict']) && quarantined(steps['accept valid recovery while quarantined'])
    && steps['load after delete'] === null && steps['accept revoked'] === true && quarantined(steps['accept recovery dropping revocation'])
    && quarantined(steps['load after dropped revocation']), roster);
  await close();

  // 4 + 6 (second half): full process restart on the same profile
  await launch();
  const r1 = await page();
  const reloaded = await call(r1, 'load', ws.main);
  const message2 = randomBytes(64);
  const signed2 = await call(r1, 'sign', ws.main, message2.toString('base64url'));
  record('4 restart keeps device', reloaded?.publicKey === created.publicKey && signed2.publicKey === created.publicKey && nodeVerify(created.publicKey, message2, signed2.signature),
    { backend: reloaded?.backend, samePublicKey: reloaded?.publicKey === created.publicKey });
  const rApp = await call(r1, 'load', ws.app);
  const rsp = await page(true);
  const rspApp = await call(rsp, 'load', ws.app);
  const rspSigned = await call(rsp, 'sign', ws.app, message2.toString('base64url'));
  record('6b both contexts keep their own key after restart', rApp?.publicKey === browserApp.publicKey && rspApp?.publicKey === spCreated.publicKey
    && rspApp.appContext === 'standalone' && nodeVerify(spCreated.publicKey, message2, rspSigned.signature), { browser: rApp?.appContext, standalone: rspApp?.appContext });
  await close();

  // 7
  const fresh = join(cache, `profile-${args.browser}-fresh-${Date.now()}`);
  context = await launcher.launchPersistentContext(fresh, { headless: true, ...(args.executable ? { executablePath: args.executable } : {}) });
  const f = await page();
  const none = await call(f, 'load', ws.main);
  record('7 new profile has no device', none === null, { device: none });
  await close();
  await rm(fresh, { recursive: true, force: true });
} catch (error) {
  record('run', false, String(error?.stack ?? error));
} finally {
  await close().catch(() => {});
  server.close();
}
const failed = results.filter(r => !r.pass);
console.log(`${args.browser}: ${results.length - failed.length}/${results.length} passed${backend ? `, backend ${backend}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
