import { existsSync, readFileSync } from 'node:fs';
import { homedir } from './home.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearFolderQuietly, finishExchange, runtimeFolder, wholeVersion } from './runtime-folders.js';
import { installFtownCommandCli } from './install-ftown-command-cli.js';
import { canonicalNotifyPath, canonicalNotifyReady, installNotifyScript } from './install-notify-script.js';
import { installPiExtensions } from './pi-extension-installer.js';
import { installClaudeMod } from './claude-mod-installer.js';
import { installClaudeHooks } from './hook-installer.js';
import { installCursorHooks } from './cursor-hook-installer.js';
import { installGrokHooks } from './grok-hook-installer.js';
import { installAntigravityHooks } from './antigravity-hook-installer.js';
import { codexBinaryAvailable, ensureCodexHooks } from './codex-installer.js';
import { opencodeBinaryAvailable, installOpencodePlugin } from './opencode-plugin-installer.js';
import { ensureMusePlugin } from './muse-plugin-installer.js';
import { installFtownSkill, linkFtownSkillForAccount } from './install-ftown-skill.js';
import { createSkillSharing } from './skill-sharing.js';
import { writeHarnessAgentGuide } from './harness-installer.js';
import { ensureFtownOnPath } from './ensure-ftown-path.js';
import { readSetupState, writeSetupState, assertSetupReady, acquireSetupLock, assertSetupVersion, setupNotice } from './setup-state.js';
import { runSetupMigrations } from './setup-migrations.js';
import { accountEnv, loadAccounts, type AccountHarness, type HarnessAccount } from './accounts.js';
import { accountDirs, realFolder } from './skill-roots.js';
import { installInstructions } from './instructions.js';
import { claudeConfigDir, codexHome } from './config-dirs.js';
import { assertUpdateReservationAllowed } from './update-handoff.js';
import {
  defaultPreflightEnv,
  formatPreflight,
  runPreflight,
  type PreflightEnv,
  type PreflightReport,
} from './setup-preflight.js';

export interface IntegrationResult { name: string; status: 'installed' | 'skipped'; detail?: string }
export interface SetupDependencies {
  installRuntime: (packageRoot: string) => void;
  integrations: (runtimeRoot: string) => Promise<IntegrationResult[]>;
  skillAndPath: (runtimeRoot: string) => void;
  /** Gives harnesses and accounts that came later the shared skills. */
  sharedSkills?: () => Promise<void>;
  migrate: (repair: boolean) => string[];
}
export interface SetupResult { version: string; action: 'installed' | 'current'; migrations: string[]; integrations: IntegrationResult[] }

export function packageRoot(): string { return resolve(dirname(fileURLToPath(import.meta.url)), '..'); }
export function packageVersion(root = packageRoot()): string {
  return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
}

async function installIntegrations(root: string): Promise<IntegrationResult[]> {
  installInstructions();
  const notify = installNotifyScript(join(root, 'hooks', 'notify.sh'));
  installPiExtensions(join(root, 'pi-extension'));
  installClaudeMod(join(root, 'claude-mod'));
  if (!installClaudeHooks(notify)) throw new Error('Claude hook setup failed; fix settings.json and rerun ftown setup --repair');
  if (!installCursorHooks(notify)) throw new Error('Cursor hook setup failed; fix hooks.json and rerun ftown setup --repair');
  const grok = installGrokHooks(join(root, 'hooks', 'ftown-grok-hook.sh'));
  const antigravity = installAntigravityHooks(join(root, 'hooks', 'ftown-antigravity-hook.sh'));
  const results: IntegrationResult[] = [{ name: 'claude/cursor/pi/omp', status: 'installed' }];
  results.push(grok ? { name: 'grok', status: 'installed' } : { name: 'grok', status: 'skipped', detail: 'not installed or hook setup skipped' });
  results.push(antigravity ? { name: 'antigravity', status: 'installed' } : { name: 'antigravity', status: 'skipped', detail: 'not installed or hook setup skipped' });
  if (await codexBinaryAvailable()) {
    if (!ensureCodexHooks(join(homedir(), '.ftown', 'bin', 'ftown-harness'), notify)) throw new Error('Codex hook setup failed; fix hooks.json and rerun ftown setup --repair');
    results.push({ name: 'codex', status: 'installed' });
  } else results.push({ name: 'codex', status: 'skipped', detail: 'binary not installed' });
  if (await opencodeBinaryAvailable()) {
    installOpencodePlugin(join(root, 'opencode-plugin', 'ftown.js'));
    results.push({ name: 'opencode', status: 'installed' });
  } else results.push({ name: 'opencode', status: 'skipped', detail: 'binary not installed' });
  const muse = await ensureMusePlugin(join(root, 'muse-plugin'));
  if (muse.action === 'skipped') results.push({ name: 'muse', status: 'skipped', detail: muse.warning ?? 'binary not installed' });
  else {
    if (muse.action === 'failed' || !muse.approved || muse.warning) throw new Error(muse.warning ?? 'Muse plugin setup failed; rerun ftown setup --repair');
    results.push({ name: 'muse', status: 'installed' });
  }
  return results;
}

export function defaultDependencies(): SetupDependencies {
  return {
    installRuntime: (root) => { installFtownCommandCli(root); },
    integrations: async (root) => {
      const { env, notes } = defaultAccounts();
      const results = await withEnv(env, () => installIntegrations(root));
      for (const account of setupAccountTargets()) {
        const current = await withEnv(accountEnv(account), () => installIntegrations(root));
        results.push(...current.map(result => ({ ...result, name: `${account.id}/${result.name}` })));
      }
      return [...results, ...notes];
    },
    skillAndPath: (root) => {
      for (const env of [defaultAccounts().env, ...setupAccountTargets().map(accountEnv)]) withEnv(env, () => installFtownSkill('ftown', join(root, 'skills', 'ftown')));
      writeHarnessAgentGuide({ wrapperPath: join(homedir(), '.ftown', 'bin', 'ftown-harness') });
      ensureFtownOnPath();
    },
    sharedSkills: linkSharedSkills,
    migrate: (repair) => runSetupMigrations(repair),
  };
}

/** A shared skill that cannot be linked is no reason to fail the setup: it is reported. */
async function linkSharedSkills(): Promise<void> {
  try { for (const note of await createSkillSharing({ bridgeId: 'setup' }).catchUp()) console.log(`[Setup] Shared skill ${note}`); }
  catch (error) { console.warn(`[Setup] Shared skills were not checked: ${error instanceof Error ? error.message : String(error)}`); }
}

const VARIABLES = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' } as const;

/**
 * The default account's folder of each harness, by the same rule as for skills: when the environment names a registered account's folder,
 * it is the standard one. Setup then writes there only if that folder exists (`used`), and says so, because people who run setup
 * from an account's session do not expect it.
 */
function defaultAccounts(): { env: AccountEnv; notes: IntegrationResult[]; used: Record<AccountHarness, string> } {
  const dirs = { home: homedir(), env: process.env, platform: process.platform }, { accounts } = loadAccounts();
  const env: AccountEnv = {}, notes: IntegrationResult[] = [];
  const folder = (harness: AccountHarness, named: string): string => {
    const [{ dir }] = accountDirs(harness, dirs, accounts), name = `${harness} default account`;
    if (realFolder(dir) === realFolder(named)) return named;
    if (!existsSync(dir)) { notes.push({ name, status: 'skipped', detail: `left out: its folder ${dir} is missing` }); return named; }
    if (harness === 'claude') env.CLAUDE_CONFIG_DIR = undefined; else env.CODEX_HOME = undefined;
    notes.push({ name, status: 'installed', detail: `in ${dir}, because ${VARIABLES[harness]} names a registered account` });
    return dir;
  };
  return { used: { claude: folder('claude', claudeConfigDir()), codex: folder('codex', codexHome()) }, env, notes };
}

/** The registered accounts whose folder is not the one set up for the default account. */
export function setupAccountTargets(): HarnessAccount[] {
  const { used } = defaultAccounts();
  return loadAccounts().accounts.filter(account => realFolder(account.configDir) !== realFolder(used[account.harness]));
}

/** Install only the registered account's harness integration and skill link. */
export async function setupAccount(account: HarnessAccount): Promise<IntegrationResult[]> {
  const release = acquireSetupLock();
  try {
    assertUpdateReservationAllowed(homedir());
    if (!canonicalNotifyReady()) throw new Error('ftown notify script is not installed; run ftown setup');
    const notify = canonicalNotifyPath();
    const result = await withEnv(accountEnv(account), async () => {
      installInstructions(homedir(), process.env, account.harness);
      if (account.harness === 'claude') {
        if (!installClaudeHooks(notify)) throw new Error('Claude hook setup failed');
        return { name: 'claude', status: 'installed' } as IntegrationResult;
      }
      if (!await codexBinaryAvailable()) return { name: 'codex', status: 'skipped', detail: 'binary not installed' } as IntegrationResult;
      if (!ensureCodexHooks(join(homedir(), '.ftown', 'bin', 'ftown-harness'), notify)) throw new Error('Codex hook setup failed');
      return { name: 'codex', status: 'installed' } as IntegrationResult;
    });
    linkFtownSkillForAccount(account.configDir);
    await linkSharedSkills();
    return [result, { name: 'skill', status: 'installed' }];
  } finally { release(); }
}

/** The folders that name an account; undefined takes the variable away. */
type AccountEnv = { CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string };

function withEnv<T>(changes: AccountEnv, task: () => T): T {
  const { CLAUDE_CONFIG_DIR, CODEX_HOME } = process.env;
  const apply = (env: AccountEnv): void => {
    if (env.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
    if (env.CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = env.CODEX_HOME;
  };
  const restore = (): void => apply({ CLAUDE_CONFIG_DIR, CODEX_HOME });
  apply({ CLAUDE_CONFIG_DIR, CODEX_HOME, ...changes });
  let result: T;
  try { result = task(); } catch (error) { restore(); throw error; }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

export async function performSetup(options: { root?: string; repair?: boolean; dependencies?: SetupDependencies } = {}): Promise<SetupResult> {
  const root = options.root ?? packageRoot();
  const version = packageVersion(root);
  const release = acquireSetupLock();
  try {
  assertUpdateReservationAllowed(homedir());
  // What an interrupted setup left is no version to compare with.
  finishExchange();
  const state = readSetupState();
  let installedVersion = state.packageVersion;
  try { installedVersion = packageVersion(join(homedir(), '.ftown', 'cli')); } catch { /* Fresh runtime; durable ready version still applies. */ }
  // A record with a newer number over files of this version, and nothing else of a newer one: this setup corrects it.
  if (setupNotice(version) === null) assertSetupVersion(version, state.packageVersion);
  assertSetupVersion(version, installedVersion);
  if (!options.repair && state.packageVersion === version && loadAccounts().accounts.length === 0) {
    // Explicit repair is the recovery path for missing assets or new integrations.
    assertSetupReady(version);
    // No repair is needed to give a harness that was installed since the shared skills.
    await (options.dependencies ?? defaultDependencies()).sharedSkills?.();
    for (const folder of ['next', 'previous', 'failed'] as const) clearFolderQuietly(runtimeFolder(folder));
    return { version, action: 'current', migrations: [], integrations: [] };
  }
  const deps = options.dependencies ?? defaultDependencies();
  // The last setup ended well, so what it replaced must not come back over it when this one is stopped.
  if (state.packageVersion !== undefined && state.packageVersion === wholeVersion(runtimeFolder('cli'))) clearFolderQuietly(runtimeFolder('previous'));
  // Invalidate readiness BEFORE changing any integration; a failure remains retryable.
  const { packageVersion: _ready, ...unfinished } = state;
  writeSetupState(unfinished);
  const migrations = deps.migrate(!!options.repair);
  deps.installRuntime(root);
  const installedRoot = join(homedir(), '.ftown', 'cli');
  const integrations = await deps.integrations(installedRoot);
  deps.skillAndPath(installedRoot);
  await deps.sharedSkills?.();
  writeSetupState({ ...readSetupState(), packageVersion: version });
  // The one before stays until a bridge of this one is ready.
  for (const folder of ['next', 'failed'] as const) clearFolderQuietly(runtimeFolder(folder));
  return { version, action: 'installed', migrations, integrations };
  } finally { release(); }
}

export interface SetupCliDeps {
  /** Override the environment probe or the report builder for tests. */
  preflightEnv?: PreflightEnv;
  preflight?: (env: PreflightEnv) => PreflightReport;
  /** Override the installer so a failing preflight can be proven to block it. */
  perform?: typeof performSetup;
}

export async function runSetup(argv: string[], deps: SetupCliDeps = {}): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: ftown setup [--repair]\nInstall or upgrade local runtime, integrations, skill and PATH. --repair rechecks current setup and cleanup.\nChecks tmux, git, jq, curl, a usable shell and the Node version first: fails only on required checks, warns on the rest.');
    return 0;
  }
  if (argv.some((arg) => arg !== '--repair')) { console.error('Usage: ftown setup [--repair]'); return 1; }
  try {
    const env = deps.preflightEnv ?? defaultPreflightEnv();
    const report = (deps.preflight ?? runPreflight)(env);
    for (const line of formatPreflight(report)) console.log(line);
    if (!report.ok) {
      for (const problem of report.problems) console.error(`ftown setup: ${problem}`);
      if (report.hint) console.error(`ftown setup: ${report.hint}`);
      return 1;
    }
    const result = await (deps.perform ?? performSetup)({ repair: argv.includes('--repair') });
    console.log(`ftown setup ${result.version}: ${result.action}`);
    for (const integration of result.integrations) console.log(`  ${integration.name}: ${integration.status}${integration.detail ? ` (${integration.detail})` : ''}`);
    console.log('Open a new shell for PATH changes; run ftown start when ready.');
    return 0;
  } catch (error) {
    console.error(`ftown setup: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
