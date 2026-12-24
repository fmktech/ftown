import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const indexSource = readFileSync(new URL('./bridge-runtime.ts', import.meta.url), 'utf8');
const indexTree = ts.createSourceFile('index.ts', indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const statements: ts.Statement[] = [];
function collect(node: ts.Node): void {
  if (ts.isStatement(node)) statements.push(node);
  ts.forEachChild(node, collect);
}
collect(indexTree);
function one(predicate: (node: ts.Statement) => boolean): ts.Statement {
  const found = statements.filter(predicate);
  assert.equal(found.length, 1, 'Expected one matching startup statement');
  return found[0];
}
const declaration = (name: string) => one(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(item => item.name.getText(indexTree) === name));
const pointerWrite = one(node => ts.isTryStatement(node)
  && node.getText(indexTree).includes('writeFileSync(')
  && node.getText(indexTree).includes('bridgePointerPath'));
const pointerPublished = statements.find(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(item => item.name.getText(indexTree) === 'bridgePointerPublished'));
const ready = declaration('ready');
const dispatch = declaration('dispatchCommand');
const finishRestart = one(node => ts.isFunctionDeclaration(node) && node.name?.text === 'finishUpdateRestartAdmission');
const advice = one(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression) && node.expression.expression.getText(indexTree) === 'console.log'
  && node.expression.arguments.some(arg => ts.isStringLiteral(arg) && arg.text.includes('Run ftown security invite')));
const timer = declaration('startupTimer');
const cliSource = readFileSync(new URL('./cli-client.ts', import.meta.url), 'utf8');
const cliTree = ts.createSourceFile('cli-client.ts', cliSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const command = cliTree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'securityCommand');
assert.ok(command);

/** Execute the real composition-root gate/timer and CLI against inert dependencies.
 * No native process, listener, database, credentials or network request is created. */
async function startup(pointerFails = false, restart: 'none' | 'success' | 'failed' = 'none'): Promise<{
  before: { response: { success: boolean; error?: string } };
  after: { response: { success: boolean } };
  adviceResults: { ok: boolean; error?: string }[];
  timerMs: number;
  handled: string[];
  pointerWarnings: string[];
  startupSteps: string[];
  during: { response: { success: boolean } } | null;
  frozenDuring: boolean;
  frozenAfter: boolean;
}> {
  const adviceWithinTimer = advice.getStart(indexTree) >= timer.getStart(indexTree)
    && advice.end <= timer.end;
  const harness = `
    let callback: (() => void) | undefined;
    ${declaration('startupWork').getText(indexTree)}
    ${declaration('shutdownRun').getText(indexTree)}
    const waitBounded = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
      const deadline = realSetTimeout(() => reject(new Error('Readiness did not complete')), 2000);
      work.then(value => { realClearTimeout(deadline); resolve(value); }, error => { realClearTimeout(deadline); reject(error); });
    });
    const updateRestart = ${restart === 'none' ? 'null' : '{}'};
    let resurrectionComplete = false;
    const updateAdmission = { frozen: Boolean(updateRestart), reopen() { this.frozen = false; } };
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let reportEntered!: () => void;
    const reportCalled = new Promise<void>(resolve => { reportEntered = resolve; });
    const ack = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const reportUpdateReady = async () => { reportEntered(); await ack; };
    ${finishRestart.getText(indexTree).replace(/^export\s+/, '')}
    let timerMs = 0;
    const advicePromises: Promise<{ok: boolean; error?: string}>[] = [];
    const handled: string[] = [];
    const pointerWarnings: string[] = [];
    const startupSteps: string[] = [];
    const bridgeStateDir = '/inert';
    const bridgePointerPath = '/inert/bridge.json';
    const hookPort = 1234;
    const opts = { apiUrl: 'https://invalid.example', local: Boolean(updateRestart), solo: !updateRestart };
    const BRIDGE_VERSION = '1.0.0';
    const apiToken = 'inert';
    const dataDir = '/inert/data';
    const auth = { ownerId: 'inert' };
    const homedir = () => '/inert';
    const join = (...segments: string[]) => segments.join('/');
    const mkdirSync = () => {};
    const writeFileSync = () => { if (${pointerFails}) throw new Error('inert pointer write failure'); };
    ${pointerPublished?.getText(indexTree) ?? ''}
    const workspaceConfigured = false;
    const solo = opts.solo ? { front: { port: 8040 } } : null;
    const networkLocalOnly = false;
    const bridgeId = 'isolated-bridge';
    const security = { revalidate: async () => {}, endpoint: { id: 'inert' } };
    const updates = {}; const updateEffects = {};
    const retryPeerDeliveries = () => {};
    const sessionController = {};
    const peerControl = {};
    const hostResources = async () => ({});
    const projectBoards = {}; const storageMoves = {};
    const findDiscussionSession = async () => null;
    const observeProject = async () => ({});
    const projectDirectory = { list: async () => [] };
    const store = { listSessions: async () => { startupSteps.push('list'); return [
      { id: 'active', status: 'running', shellType: 'codex' }, { id: 'shell', status: 'running', shellType: 'shell' }, { id: 'stopped', status: 'completed', shellType: 'codex' }]; } };
    const attentionStore = { restoreIdleNotifications: async (ids: string[]) => {
      if (!resurrectionComplete || ids.join(',') !== 'active') throw new Error('Invalid idle restore ordering or sessions');
      startupSteps.push('restore');
    } };
    const pullRequestStatuses = {};
    const sessionImages = {}; const readHostClipboard = async () => false;
    const pullRequestReview = {};
    const publishRouter = { handleCommand() {} };
    const resurrection = { resurrectSessions: async () => { startupSteps.push('resurrect'); } };
    const localApiServer = { restoringSessions(restored: Promise<void>) {
      if (resurrectionComplete) throw new Error('Announced too late');
      startupSteps.push('restoring');
      void restored.then(() => startupSteps.push('restored'));
    } };
    const coordination = { escalateOrphanedParentItems: async (options?: { remote?: boolean }) => {
      if (options?.remote !== false) throw new Error('Start-up must not wait for other bridges');
      if (!resurrectionComplete) throw new Error('Invalid orphan sweep ordering');
      startupSteps.push('sweep');
      return [];
    } };
    const applicationJson = (value: unknown) => value;
    const randomUUID = () => 'isolated-command';
    const createCommandHandler = (deps: { publishCommandResponse: (response: unknown) => Promise<void>; pullRequestStatuses: unknown; pullRequestReview: unknown }) => async (data: { type: string }) => {
      if (deps.pullRequestStatuses !== pullRequestStatuses) throw new Error('Status service dependency not forwarded');
      if (deps.pullRequestReview !== pullRequestReview) throw new Error('Review service dependency not forwarded');
      handled.push(data.type);
      await deps.publishCommandResponse({ requestId: 'isolated-command', success: true, data: { invitation: 'inert' } });
    };
    const setTimeout = (next: () => void, milliseconds: number) => { callback = next; timerMs = milliseconds; };
    const runHandoff = async () => ({ session: { id: 'inert' } });
    ${ready.getText(indexTree)}
    ${dispatch.getText(indexTree)}
    const messageFor = (application: unknown) => ({ envelope: { messageId: 'isolated-command' }, application, principal: {} });
    const localApplication = async (_pointer: unknown, application: unknown) => dispatchCommand(messageFor(application) as never);
    ${command.getText(cliTree).replace(/^export\s+/, '')}
    const console = {
      log(message: string) {
        if (message.includes('Run ftown security invite')) {
          advicePromises.push(securityCommand({ bridgeId } as never, 'security_invite')
            .then(() => ({ok: true}), (error: Error) => ({ok: false, error: error.message})));
        }
      },
      error(message: string) { pointerWarnings.push(message); },
    };
    ${pointerWrite.getText(indexTree)}
    const probe = { type: 'application', route: { kind: 'command', command: 'security_invite', requestId: 'isolated-command', sessionId: null }, data: { type: 'security_invite' }, mcp: null };
    const before = await dispatchCommand(messageFor(probe) as never);
    ${adviceWithinTimer ? '' : advice.getText(indexTree)}
    ${timer.getText(indexTree)}
    callback!();
    let during = null;
    let frozenDuring = false;
    if (updateRestart) {
      await waitBounded(reportCalled);
      during = await dispatchCommand(messageFor(probe) as never);
      frozenDuring = updateAdmission.frozen;
      if (${restart === 'failed'}) rejectReady(new Error('ack failed')); else resolveReady();
    }
    if (!startupWork) throw new Error('Startup callback did not schedule work');
    await waitBounded(startupWork);
    const adviceResults = await Promise.all(advicePromises);
    const after = await dispatchCommand(messageFor(probe) as never);
    return { before, after, adviceResults, timerMs, handled, pointerWarnings, startupSteps, during, frozenDuring, frozenAfter: updateAdmission.frozen };
  `;
  const js = ts.transpileModule(harness, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (realSetTimeout: typeof setTimeout, realClearTimeout: typeof clearTimeout) => Promise<Awaited<ReturnType<typeof startup>>>;
  return new AsyncFunction('realSetTimeout', 'realClearTimeout', js)(setTimeout, clearTimeout);
}

test('Solo invite advice is emitted only when its actual encrypted CLI command can dispatch', async () => {
  const result = await startup();
  assert.deepEqual(result.adviceResults, [{ ok: true }], 'The advised invite must succeed at the advertised readiness milestone');
});

test('startup keeps its command gate closed until the existing readiness timer', async () => {
  const result = await startup();
  assert.equal(result.timerMs, 2000);
  assert.deepEqual(result.startupSteps, ['resurrect', 'restoring', 'restored', 'sweep', 'list', 'restore']);
  assert.equal(result.before.response.success, false);
  assert.equal(result.before.response.error, 'bridge_offline');
  assert.equal(result.after.response.success, true);
  assert.ok(result.handled.every(type => type === 'security_invite'));
});


test('failed pointer publication does not advertise the local invitation command', async () => {
  const result = await startup(true);
  assert.deepEqual(result.adviceResults, [], 'An invitation must not be advertised without a usable current pointer');
  assert.deepEqual(result.pointerWarnings, ['[Bridge] Failed to write bridge pointer:']);
  assert.equal(result.after.response.success, true, 'Pointer failure must not alter the command gate itself');
});


test('update restart holds the actual command gate until private readiness completes', async () => {
  const result = await startup(false, 'success');
  assert.equal(result.before.response.success, false);
  assert.equal(result.during?.response.success, false);
  assert.equal(result.frozenDuring, true);
  assert.equal(result.after.response.success, true);
  assert.equal(result.frozenAfter, false);
});

test('failed private readiness leaves the command gate and admission closed', async () => {
  const result = await startup(false, 'failed');
  assert.equal(result.during?.response.success, false);
  assert.equal(result.after.response.success, false);
  assert.equal(result.frozenDuring, true);
  assert.equal(result.frozenAfter, true);
  assert.deepEqual(result.adviceResults, []);
  assert.deepEqual(result.pointerWarnings, ['[Bridge] Startup readiness failed:']);
});
