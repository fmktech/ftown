import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { BridgeUpdateCoordinator, type BridgeUpdateDependencies } from './bridge-update.js';
import { FORWARDED, UpdateAdmission } from './update-admission.js';
import { NpmUnreachableError } from './update-release.js';
import { UpdateNotBegun } from './way-back.js';
import type { VerifiedPrincipal } from './security/protocol.js';
import type { PreparedRelease, StableRelease, UpdateReceipt } from './update-runtime-contract.js';

const principal = { bridgeId: 'bridge', permissions: ['read', 'control'] } as VerifiedPrincipal;
const release: StableRelease = { version: '2.0.0', gitHead: 'a', integrity: 'sha512-a', tarballUrl: 'https://registry.npmjs.org/ftown/-/ftown-2.0.0.tgz', nodeEngine: '>=22.0.0' };
const prepared: PreparedRelease = { protocol: 1, operationId: '12345678-1234-4234-8234-123456789abc', targetVersion: '2.0.0', jobDir: '/job', packageRoot: '/job/pkg', packageEntry: '/job/pkg/dist/ftown-cli.js' };
const id = prepared.operationId;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture() {
  let receipt: UpdateReceipt | null = null, authorized = true, busy = false;
  const effects: string[] = [];
  const deps: BridgeUpdateDependencies = {
    bridgeId: 'bridge', currentVersion: '1.0.0', stagingRoot: '/tmp/updates',
    restart: { mode: 'local', home: '/home', dataDir: '/home/.ftown/data', cwd: '/home', apiUrl: '', bridgeId: 'bridge', ownerId: 'owner', endpointId: 'endpoint' },
    support: () => null, setupRefusal: () => null, busy: async () => busy ? 'a session is just starting or ending' : null,
    authorize: async (_p, permission) => { if (!authorized && permission === 'control') throw new Error('revoked'); },
    resolve: async () => release,
    reserve: async () => { effects.push('reserve'); return { release: async () => { effects.push('release'); } }; },
    prepare: async () => { effects.push('stage'); return prepared; },
    discard: async () => { effects.push('discard'); },
    prepareHandoff: async () => { effects.push('prepare'); return { commit: async () => { effects.push('commit'); }, cancel: async () => { effects.push('cancel'); } }; },
    readReceipt: async () => receipt, writeReceipt: async value => { receipt = value; effects.push(`receipt:${value.operation.phase}`); },
    shutdown: async () => { effects.push('shutdown'); }, admission: new UpdateAdmission(),
  };
  return { deps, effects, revoke: () => { authorized = false; }, setBusy: (v: boolean) => { busy = v; }, receipt: () => receipt };
}

test('known incompatible release reports its version and cannot be accepted or staged', async () => {
  const f = fixture();
  f.deps.nodeVersion = '24.12.0';
  f.deps.resolve = async () => ({ ...release, nodeEngine: '^24.22.1 || >=26.12.1' });
  const coordinator = new BridgeUpdateCoordinator(f.deps);
  const status = await coordinator.snapshot(principal);
  assert.equal(status.latestVersion, '2.0.0');
  assert.equal(status.availability, 'available');
  assert.equal(status.currentNodeVersion, '24.12.0');
  assert.equal(status.requiredNodeEngine, '^24.22.1 || >=26.12.1');
  assert.equal(status.blockedReason, 'node_incompatible');
  assert.equal(status.canUpdate, false);
  f.setBusy(true);
  assert.equal((await coordinator.snapshot(principal)).blockedReason, 'node_incompatible');
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'node_incompatible' });
  assert.deepEqual(f.effects, []);
});

test('supported release is eligible and existing control and launch guards take priority', async () => {
  const f = fixture();
  f.deps.nodeVersion = '24.22.1';
  f.deps.resolve = async () => ({ ...release, nodeEngine: '^24.22.1 || >=26.12.1' });
  const coordinator = new BridgeUpdateCoordinator(f.deps);
  assert.equal((await coordinator.snapshot(principal)).canUpdate, true);
  f.deps.support = () => 'unsupported_launch';
  assert.equal((await coordinator.snapshot(principal)).blockedReason, 'unsupported_launch');
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'updates_disabled' });
  f.revoke();
  assert.equal((await coordinator.snapshot(principal)).blockedReason, 'permission_denied');
  assert.deepEqual(f.effects, []);
});

test('request is idempotent and effects wait for both response signals', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  const first = await coordinator.request(principal, '2.0.0', id);
  assert.deepEqual(f.effects, ['receipt:staging']);
  const duplicate = await coordinator.request(principal, '2.0.0', id);
  assert.equal(duplicate.ticket, null);
  await assert.rejects(coordinator.request(principal, '2.0.1', id));
  first.ticket!.markSealed(); await tick(); assert.deepEqual(f.effects, ['receipt:staging']);
  first.ticket!.markDelivered(); await tick(); await tick();
  assert.deepEqual(f.effects, ['receipt:staging', 'reserve', 'stage', 'prepare', 'receipt:prepared', 'receipt:restarting', 'commit', 'shutdown']);
});

test('undelivered response records failure without staging', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  const request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.cancel(); request.ticket!.markDelivered(); await tick();
  assert.deepEqual(f.effects, ['receipt:staging', 'receipt:failed']);
  assert.equal(f.receipt()?.operation.phase, 'failed');
});

test('revocation after staging releases admission and owned resources', async () => {
  const f = fixture();
  f.deps.prepare = async () => { f.effects.push('stage'); f.revoke(); return prepared; };
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.deepEqual(f.effects, ['receipt:staging', 'reserve', 'stage', 'discard', 'release', 'receipt:failed']);
  assert.equal(f.deps.admission.isFrozen, false);
});

test('busy and control permission reject without staging', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.setBusy(true);
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'bridge_busy' });
  assert.deepEqual(f.effects, []);
  f.setBusy(false); f.revoke();
  const status = await coordinator.snapshot(principal);
  assert.equal(status.canUpdate, false); assert.equal(status.blockedReason, 'permission_denied');
  await assert.rejects(coordinator.request(principal, '2.0.0', id));
});

test('uncertain helper exit keeps admission closed and retains recovery evidence', async () => {
  const f = fixture();
  f.deps.prepareHandoff = async () => { throw Object.assign(new Error('uncertain'), { code: 'handoff_uncertain' }); };
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.equal(f.deps.admission.isFrozen, true);
  assert.equal(f.effects.includes('discard'), false);
  assert.equal(f.effects.includes('release'), false);
  assert.equal(f.receipt()?.operation.phase, 'restarting');
});

test('changed stable target is rejected before receipt or effects', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  await assert.rejects(coordinator.request(principal, '1.9.0', id), { code: 'update_target_changed' });
  assert.deepEqual(f.effects, []);
  await assert.rejects(coordinator.request(principal, '2.0.0-rc.1', id), { code: 'invalid_update_request' });
});

test('execution independently checks latest again before staging', async () => {
  const f = fixture(); let checks = 0;
  f.deps.resolve = async () => ++checks === 1 ? release : { ...release, version: '2.1.0' };
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.equal(checks, 2); assert.equal(f.effects.includes('stage'), false);
  assert.equal(f.effects.includes('release'), true); assert.equal(f.receipt()?.operation.phase, 'failed');
});

test('failed helper cancellation keeps admission frozen and does not discard its stage', async () => {
  const f = fixture();
  f.deps.prepareHandoff = async () => ({
    commit: async () => { throw new Error('unknown commit'); },
    cancel: async () => { throw new Error('no exit proof'); },
  });
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.equal(f.deps.admission.isFrozen, true);
  assert.equal(f.effects.includes('discard'), false); assert.equal(f.effects.includes('release'), false);
});

test('revocation after helper commit cancels it before shutdown', async () => {
  const f = fixture();
  f.deps.prepareHandoff = async () => ({
    commit: async () => { f.effects.push('commit'); f.revoke(); },
    cancel: async () => { f.effects.push('cancel'); },
  });
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.equal(f.effects.includes('cancel'), true); assert.equal(f.effects.includes('shutdown'), false);
  assert.equal(f.deps.admission.isFrozen, false);
});


test('uncertain staging process freezes admission and preserves reservation', async () => {
  const f = fixture();
  f.deps.prepare = async () => { f.effects.push('stage'); throw Object.assign(new Error('child exit unknown'), { code: 'update_process_uncertain' }); };
  const coordinator = new BridgeUpdateCoordinator(f.deps), request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); await tick(); await tick();
  assert.equal(f.deps.admission.isFrozen, true);
  assert.equal(f.effects.includes('discard'), false); assert.equal(f.effects.includes('release'), false);
  assert.equal(f.receipt()?.operation.phase, 'restarting');
  await assert.rejects(coordinator.request(principal, '2.0.0', '12345678-1234-4234-8234-123456789abd'), { code: 'update_in_progress' });
});


test('manual setup recommends a newer release or the installed version without changing availability', async () => {
  const cases = [
    { label: 'newer', latest: '2.0.0', manual: 'npx ftown@2.0.0 setup', availability: 'available', canUpdate: true, blockedReason: null },
    { label: 'equal', latest: '1.0.0', manual: 'npx ftown@1.0.0 setup', availability: 'current', canUpdate: false, blockedReason: null },
    { label: 'installed ahead', latest: '0.19.57', manual: 'npx ftown@1.0.0 setup', availability: 'current', canUpdate: false, blockedReason: null },
    { label: 'unavailable', latest: null, manual: 'npx ftown@1.0.0 setup', availability: 'unknown', canUpdate: false, blockedReason: 'release_unavailable' },
  ] as const;
  for (const scenario of cases) {
    const f = fixture();
    f.deps.resolve = async () => { if (!scenario.latest) throw new Error('registry unavailable'); return { ...release, version: scenario.latest }; };
    const status = await new BridgeUpdateCoordinator(f.deps).snapshot(principal);
    assert.equal(status.manualCommand, scenario.manual, scenario.label);
    assert.equal(status.latestVersion, scenario.latest, scenario.label);
    assert.equal(status.availability, scenario.availability, scenario.label);
    assert.equal(status.canUpdate, scenario.canUpdate, scenario.label);
    assert.equal(status.blockedReason, scenario.blockedReason, scenario.label);
  }
});

test('automatic checks defer while busy and share a single handoff when eligible', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.setBusy(true);
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual(f.effects, []);
  f.setBusy(false);
  await Promise.all([coordinator.checkAutomaticUpdate(), coordinator.checkAutomaticUpdate()]);
  assert.equal(f.effects.filter(effect => effect === 'shutdown').length, 1);
});

test('no update runs to a version whose setup would refuse, also when that shows after the download, and the command corrects it', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps), asked: string[] = [];
  const refuse = (target: string) => { asked.push(target); return 'npx ftown@3.0.0 setup --repair'; };
  f.deps.setupRefusal = refuse;
  const { blockedReason, canUpdate, manualCommand } = await coordinator.snapshot(principal);
  assert.deepEqual([blockedReason, canUpdate, manualCommand], ['setup_record', false, 'npx ftown@3.0.0 setup --repair']);
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'updates_disabled' });
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual([f.effects, [...new Set(asked)]], [[], ['2.0.0']]);
  const prepare = f.deps.prepare, prepareHandoff = f.deps.prepareHandoff;
  for (const late of ['prepare', 'prepareHandoff'] as const) {
    f.deps.setupRefusal = () => null;
    f.deps.prepare = async (...args) => { if (late === 'prepare') f.deps.setupRefusal = refuse; return prepare(...args); };
    f.deps.prepareHandoff = async (...args) => { if (late === 'prepareHandoff') f.deps.setupRefusal = refuse; return prepareHandoff(...args); };
    await coordinator.checkAutomaticUpdate();
    assert.ok(!f.effects.includes('commit') && !f.effects.includes('shutdown'), `the bridge goes on: ${late}`);
  }
});

test('while others can change the folder of ftown there is a reason to read, no attempt, and it goes on once that is corrected', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps); let open = true;
  f.deps.folderOpen = () => open;
  for (let time = 0; time < 3; time++) await coordinator.checkAutomaticUpdate();
  assert.deepEqual([f.effects, f.receipt(), coordinator.blockedByFolder], [[], null, '2.0.0']);
  const status = await coordinator.snapshot(principal);
  assert.deepEqual([status.blockedReason, status.openFolder, status.canUpdate, status.manualCommand, status.operation], ['setup_record', true, false, 'chmod 700 ~/.ftown', null]);
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'updates_disabled', message: /Other users of this computer can change ~\/\.ftown\. Run: chmod 700/ });
  // Where the bridge does not update itself anyway, the command is the one for a setup by hand.
  f.deps.support = () => 'unsupported_launch'; f.deps.managed = () => true; f.deps.setupRefusal = () => 'npx ftown@3.0.0 setup --repair';
  const byHand = await coordinator.snapshot(principal);
  assert.deepEqual([byHand.blockedReason, 'openFolder' in byHand, byHand.manualCommand], ['unsupported_launch', false, 'npx ftown@3.0.0 setup --repair']);
  f.deps.support = () => null; f.deps.managed = () => false; f.deps.setupRefusal = () => null;
  open = false;
  const corrected = await coordinator.snapshot(principal);
  assert.deepEqual([corrected.blockedReason, 'openFolder' in corrected, corrected.canUpdate, coordinator.blockedByFolder], [null, false, true, null]);
  await coordinator.checkAutomaticUpdate();
  assert.ok(f.effects.includes('shutdown'));
});

test('disabled automatic updates do not contact the registry', async () => {
  const f = fixture();
  f.deps.support = () => 'not_enabled';
  f.deps.resolve = async () => assert.fail('unexpected registry request');
  await new BridgeUpdateCoordinator(f.deps).checkAutomaticUpdate();
  assert.deepEqual(f.effects, []);
});

test('an automatic update waits for a newer version when this one was tried; by hand it can be tried again', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.deps.tried = version => version === '2.0.0';
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual(f.effects, []);
  assert.equal((await coordinator.snapshot(principal)).canUpdate, true);
  await coordinator.request(principal, '2.0.0', id);
  assert.deepEqual(f.effects, ['receipt:staging']);
  const next = fixture(); next.deps.tried = version => version === '1.9.0';
  await new BridgeUpdateCoordinator(next.deps).checkAutomaticUpdate();
  assert.equal(next.effects.at(-1), 'shutdown');
});

test('a bridge that a service manager runs does not update itself, but tells of the new version', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  let managed = true, asked = 0;
  Object.assign(f.deps, { managed: () => managed, restartCommand: () => 'sudo systemctl restart ftown', support: () => managed ? 'unsupported_launch' : null, refreshSupport: async () => { asked++; } });
  assert.equal(coordinator.waiting, null);
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual([coordinator.waiting, f.effects, asked], ['2.0.0', [], 1]);
  const status = await coordinator.snapshot(principal);
  assert.deepEqual([status.canUpdate, status.blockedReason, status.serviceManager, status.restartCommand, status.manualCommand], [false, 'unsupported_launch', true, 'sudo systemctl restart ftown', 'npx ftown@2.0.0 setup']);
  await assert.rejects(coordinator.request(principal, '2.0.0', id), { code: 'updates_disabled' });
  managed = false;
  assert.deepEqual([coordinator.waiting, Object.keys(await coordinator.snapshot(principal)).filter(key => ['serviceManager', 'restartCommand'].includes(key))], [null, []]);
  // Updates that are switched off stay silent.
  managed = true; f.deps.support = () => 'not_enabled';
  assert.equal(coordinator.waiting, null);
});

test('an update that cannot be undone is not begun, and says why', async () => {
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.deps.prepare = async () => { throw new UpdateNotBegun('Not enough free space: x'); };
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual([f.receipt()!.operation.phase, f.receipt()!.operation.error], ['failed', 'Not enough free space: x']);
  assert.ok(!f.effects.includes('shutdown') && f.effects.includes('release'));
  const long = fixture(); long.deps.prepare = async () => { throw new UpdateNotBegun('x'.repeat(2_000)); };
  await new BridgeUpdateCoordinator(long.deps).checkAutomaticUpdate();
  assert.equal(long.receipt()!.operation.error!.length, 500);
});

/** Runs what is due, in order, on a clock of its own. */
function clock(f: ReturnType<typeof fixture>) {
  let now = 0;
  const due = new Set<{ at: number; run: () => void }>();
  f.deps.now = () => now;
  f.deps.later = (ms, run) => { const entry = { at: now + ms, run }; due.add(entry); return () => { due.delete(entry); }; };
  return { due, now: () => now, async to(minutes: number) {
    for (;;) {
      const next = [...due].filter(entry => entry.at <= minutes * 60_000).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      due.delete(next); now = next.at; next.run();
      for (let i = 0; i < 20; i++) await tick();
    }
    now = minutes * 60_000;
  } };
}
const logged = (t: TestContext) => {
  const lines: string[] = [];
  for (const kind of ['log', 'warn'] as const) t.mock.method(console, kind, (line: string) => { lines.push(line); });
  return lines;
};

test('an update closes in two steps: first for what goes through this computer, and for the rest only when that has ended', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), { admission } = f.deps, coordinator = new BridgeUpdateCoordinator(f.deps);
  const forwarded = admission.enter(FORWARDED);
  const update = coordinator.checkAutomaticUpdate();
  while (!f.effects.includes('stage')) await tick();
  await tick();
  assert.throws(() => admission.enter(FORWARDED), /being updated/);
  const change = admission.enter('send_message');
  t.mock.timers.tick(24_000); forwarded();
  await tick(); await tick();
  assert.throws(() => admission.enter('send_message'), /being updated/);
  assert.equal(f.effects.includes('prepare'), false, 'the change is still open');
  t.mock.timers.tick(14_000); change();
  await update;
  assert.equal(f.effects.at(-1), 'shutdown');
});

test('a request that never ends stops the update, opens both doors, and the log and the dashboard say why', async t => {
  const lines = logged(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [operation, ms, sentence] of [[FORWARDED, 25_000, /waiting for another computer/], ['send_message', 15_000, /still being changed/]] as const) {
    const f = fixture(), { admission } = f.deps, coordinator = new BridgeUpdateCoordinator(f.deps);
    const held = [admission.enter(operation), admission.enter(operation)];
    const update = coordinator.checkAutomaticUpdate();
    while (!f.effects.includes('stage')) await tick();
    await tick(); await tick();
    t.mock.timers.tick(ms);
    await update;
    assert.deepEqual(f.effects.slice(-3), ['discard', 'release', 'receipt:failed']);
    assert.match(f.receipt()!.operation.error!, sentence);
    assert.match(f.receipt()!.operation.error!, /npx ftown@2\.0\.0 setup, then ftown restart/);
    assert.match(lines.at(-1)!, new RegExp(`Update to 2\\.0\\.0 not started after \\d+ s: still open after ${ms / 1000} s: ${operation} \\(2\\)`));
    admission.enter(FORWARDED)(); admission.enter()();
    for (const release of held) release();
  }
});

test('every reason reaches the log, and the dashboard gets a sentence that fits it', async t => {
  const lines = logged(t);
  for (const [error, sentence] of [[new NpmUnreachableError('npm could not be reached: ENOTFOUND'), /npm, where new versions come from/],
    [new Error('Update staging failed: EACCES'), /bridge\.log/]] as const) {
    const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
    f.deps.prepare = async () => { throw error; };
    await coordinator.checkAutomaticUpdate();
    assert.match(f.receipt()!.operation.error!, sentence);
    assert.ok(lines.at(-1)!.includes(error.message));
  }
  const f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.deps.prepare = async () => { f.setBusy(true); return prepared; };
  await coordinator.checkAutomaticUpdate();
  assert.match(f.receipt()!.operation.error!, /a session was just starting or ending/);
  assert.doesNotMatch(f.receipt()!.operation.error!, /ftown restart/, 'a restart by hand would end that session');
  assert.match(lines.at(-1)!, /a session is just starting or ending/);
});

test('a passing hindrance is tried again after 2, 5 and 10 minutes, once per version, then every half hour', async t => {
  logged(t);
  const f = fixture(), time = clock(f), tries: number[] = [];
  let version = '2.0.0';
  f.deps.resolve = async () => ({ ...release, version });
  f.deps.prepare = async () => { tries.push(time.now() / 60_000); throw new NpmUnreachableError('npm answered 503'); };
  const coordinator = new BridgeUpdateCoordinator(f.deps);
  for (let minute = 30; minute <= 24 * 60; minute += 30) {
    await time.to(minute);
    if (minute === 12 * 60) version = '2.1.0';
    await coordinator.checkAutomaticUpdate();
  }
  assert.deepEqual(tries.slice(0, 6), [30, 32, 37, 47, 60, 90]);
  assert.deepEqual(tries.filter(minute => minute >= 720 && minute < 780), [720, 722, 727, 737, 750]);
  assert.equal(tries.length, 48 + 3 + 3);
});

test('no repeat follows what does not pass, an update by the button, or a helper that had started', async t => {
  logged(t);
  const f = fixture(), time = clock(f), coordinator = new BridgeUpdateCoordinator(f.deps), prepare = f.deps.prepare;
  f.deps.prepare = async () => { throw new Error('Invalid release integrity'); };
  await coordinator.checkAutomaticUpdate();
  assert.equal(time.due.size, 0);
  f.deps.prepare = async () => { throw new NpmUnreachableError('offline'); };
  const request = await coordinator.request(principal, '2.0.0', id);
  request.ticket!.markSealed(); request.ticket!.markDelivered(); for (let i = 0; i < 9; i++) await tick();
  assert.equal(f.receipt()?.operation.phase, 'failed'); assert.equal(time.due.size, 0);
  f.deps.prepare = prepare;
  const handoff = f.deps.prepareHandoff;
  f.deps.prepareHandoff = async (...args) => { f.setBusy(true); return handoff(...args); };
  await coordinator.checkAutomaticUpdate();
  assert.match(f.receipt()!.operation.error!, /a session was just/); assert.equal(time.due.size, 0);
});

test('a waiting repeat is called off by a person\'s own update and by the end of the bridge', async t => {
  logged(t);
  const f = fixture(), time = clock(f), coordinator = new BridgeUpdateCoordinator(f.deps);
  f.deps.prepare = async () => { throw new NpmUnreachableError('offline'); };
  await coordinator.checkAutomaticUpdate(); assert.equal(time.due.size, 1);
  const request = await coordinator.request(principal, '2.0.0', id);
  assert.equal(time.due.size, 0); request.ticket!.cancel(); await tick();
  await coordinator.checkAutomaticUpdate(); assert.equal(time.due.size, 1);
  coordinator.stopRepeats(); assert.equal(time.due.size, 0);
});

test('a check that is skipped says why once for each version and reason, and so does one that npm does not answer', async t => {
  const lines = logged(t), f = fixture(), coordinator = new BridgeUpdateCoordinator(f.deps);
  let now = 0; f.deps.now = () => now; const later = new BridgeUpdateCoordinator(f.deps);
  f.setBusy(true);
  await coordinator.checkAutomaticUpdate(); await coordinator.checkAutomaticUpdate();
  assert.deepEqual(lines, ['[Bridge] Update to 2.0.0 waits: a session is just starting or ending']);
  f.deps.tried = () => true;
  await coordinator.checkAutomaticUpdate();
  assert.match(lines[1], /tried before/);
  f.deps.resolve = async () => { throw new NpmUnreachableError('npm answered 502'); };
  for (let i = 0; i < 3; i++) { await later.checkAutomaticUpdate(); now += 30 * 60_000; }
  assert.equal(lines.length, 3); assert.match(lines[2], /npm answered 502/);
});

test('events of agents that came while the door was closed are handled before the old version ends', async () => {
  const f = fixture(), { admission } = f.deps, coordinator = new BridgeUpdateCoordinator(f.deps);
  const handoff = f.deps.prepareHandoff;
  f.deps.prepareHandoff = async (...args) => {
    admission.whenOpen(release => { void tick().then(() => { f.effects.push('event'); release(); }); });
    return handoff(...args);
  };
  await coordinator.checkAutomaticUpdate();
  assert.deepEqual(f.effects.slice(-3), ['commit', 'event', 'shutdown']);
});
