#!/usr/bin/env node
import { executeCli, isCliEntry } from './cli-entry.js';
import { assertBridgeRuntime, nodeStatus } from './node-runtime.js';
export { isCliEntry } from './cli-entry.js';

export function usage(): string {
  return `Usage: ftown [bridge options]
       ftown <migrate|init|join|invite|approve|workspace|dashboard|setup|start|stop|restart|sessions|harness|env|accounts|security|quota|status|board|events|attention|brief|worktrees|plan|bridges|transfer|forward|instructions|skills|projects|boards|tickets|discuss> [args...]

With no subcommand, start the bridge. Run setup, then ftown init or ftown join before the first workspace start.
Add --bridge <name|id> (or set FTOWN_BRIDGE) to run sessions, status, board, events, attention, brief,
worktrees, plan, projects, boards, tickets or discuss commands on another bridge of your workspace.

Subcommands:
  migrate     Import sessions and projects from an old bridge folder
  init        Create an independent workspace and recovery kit
  invite      Issue a one-use workspace invitation
  join        Enroll this device in a workspace
  approve     Approve an enrollment after comparing both screens
  workspace   Inspect membership, revoke a device, sync or recover a writer
  setup      Install or upgrade local CLI, hooks, plugins and skill (--repair to recheck, --previous for the version before the last update)
  start      Start a workspace bridge in the background (--foreground to keep it in this terminal)
  stop       Gracefully stop the local bridge
  restart    Restart the background bridge with the options and environment it was started with
  dashboard   Open this workspace writer’s local browser dashboard
  client     Join and use a workspace with the trusted native client
  sessions   List, create, read and drive ftown agent sessions
  harness    Inspect and drive the local ftown-bridge harness
  security   Manage Solo browser access and inspect encrypted endpoints
  env        Manage per-provider machine tokens (~/.ftown/env.json)
  accounts   Manage registered Claude and Codex accounts
  quota      Subscription quota left, routing advice and model lists per harness (--json for agents)
  status     Own status card: show, set or clear
  board      Child-session board for this session's tree
  discuss     Manage project channels, threads and session notifications
  boards      Manage project boards and columns
  projects    List and manage hosted projects
  tickets      Manage project tickets, subtasks, comments, worker links and bridge messages
  events     Tree event log for this session's tree
  attention  Answer or escalate questions routed from child sessions
  brief      Manager brief for a session (show, set, note)
  worktrees  List, prune or remove git worktrees that ftown made
  plan       Manager plan list (add, start, done, drop, todo, edit, rm)
  bridges    List the other bridges of this workspace (--probe to check which answer)
  instructions  Read bridge guidance or sync shared global instructions
  skills     List, compare and share agent skills per computer, harness and account
  transfer   Copy a folder once between paired bridges
  forward    Open a port of another bridge on this computer`;
}

export async function runFtown(argv: string[], start?: (argv: string[]) => Promise<number>, standalone = false): Promise<number> {
  const [group, ...rawArgs] = argv;
  if (['--help', '-h', 'help'].includes(group)) { console.log(usage()); return 0; }
  const startRequested = !group || group.startsWith('-') || group === 'start';
  const workspaceStatus = group === 'workspace' &&
    (rawArgs[0] === 'status' || (rawArgs[0] === 'browser-devices' && rawArgs[1] === 'status'));
  if ((startRequested || ['restart', 'setup', 'init', 'join', 'invite', 'approve', 'workspace', 'dashboard', 'client'].includes(group)) && !workspaceStatus) {
    if (argv[argv.length - 1] === '--help' || argv[argv.length - 1] === '-h') {
      const runtime = nodeStatus(process.versions.node);
      if (!runtime.ok) { console.log(usage() + '\n\n' + runtime.detail); return 0; }
    }
    assertBridgeRuntime();
  }
  if ((startRequested && !start) || group === 'setup' || group === 'restart') {
    // Both before the exchange: afterwards the folder of this program has another name.
    const [{ entryAfterExchange, installedEntry }, { runAgain }, { backBeforeStart, putBackPrevious }] = await Promise.all([import('./runtime-folders.js'), import('./start-commands.js'), import('./way-back.js')]);
    if (group === 'setup' && rawArgs.includes('--previous')) return putBackPrevious(rawArgs, runAgain);
    const entry = await entryAfterExchange();
    if (entry) return runAgain(entry, argv);
    // A background start asks here and not again in the bridge it starts; an update looks after its own bridge.
    const own = process.env.FTOWN_BACKGROUND_BRIDGE !== '1' && !process.env.FTOWN_UPDATE_CONTEXT && process.env.FTOWN_UPGRADE_DONE !== '1' && !argv.some(arg => ['--help', '-h'].includes(arg));
    if (startRequested && own && backBeforeStart(process.stdin.isTTY === true || process.stdout.isTTY === true)) return runAgain(installedEntry(), argv);
  }
  if (startRequested) {
    const launch = start ?? (await import('./start-commands.js')).runStart;
    const args = group === 'start' ? rawArgs : argv;
    if (start) return launch(args);
    const { runBridgeStart } = await import('./bridge-lifecycle.js');
    return runBridgeStart(args, launch, group === 'start');
  }
  if (group === 'stop') return (await import('./bridge-lifecycle.js')).stopBridge(rawArgs);
  if (group === 'restart') return (await import('./bridge-lifecycle.js')).restartBridge(rawArgs, async args => (await import('./start-commands.js')).runStart(args));
  if (['init', 'join', 'invite', 'approve', 'workspace'].includes(group)) {
    const { runWorkspaceCli } = await import('./workspace/cli.js');
    return runWorkspaceCli(argv, standalone);
  }
  if (group === 'migrate') return (await import('./migrate-cli.js')).runMigrate(rawArgs);
  if (group === 'dashboard') return (await import('./workspace/local-dashboard-cli.js')).runLocalDashboard(rawArgs);
  if (group === 'client') return (await import('./workspace/native-client-cli.js')).runNativeClient(rawArgs);
  if (group === 'instructions') return (await import('./instructions-cli.js')).runInstructions(rawArgs);
  if (group === 'skills') return (await import('./skills-cli.js')).runSkills(rawArgs);
  if (group === 'transfer') return (await import('./transfer-cli.js')).runTransfer(rawArgs);
  if (group === 'forward') return (await import('./forward-cli.js')).runForward(rawArgs);
  const { extractBridgeOption, PEER_GROUPS } = await import('./peers-cli.js');
  const { setPeerTarget } = await import('./cli-client.js');
  let args = rawArgs;
  // Cross-bridge control: --bridge <target> (or FTOWN_BRIDGE) forwards this command's requests to another bridge of the account.
  if (group !== 'setup') {
    let extracted: { args: string[]; target: string | null };
    try { extracted = extractBridgeOption(rawArgs); }
    catch (error) { console.error(`ftown: ${error instanceof Error ? error.message : String(error)}`); return 1; }
    args = extracted.args;
    const target = extracted.target ?? (process.env.FTOWN_BRIDGE?.trim() || null);
    if (target !== null && extracted.target !== null && !PEER_GROUPS.has(group)) {
      console.error(`ftown: --bridge is not supported for "${group}" (supported: ${[...PEER_GROUPS].join(', ')})`);
      return 1;
    }
    // FTOWN_BRIDGE applies only where forwarding is supported; local-only groups ignore it.
    setPeerTarget(PEER_GROUPS.has(group) ? target : null);
  }
  switch (group) {
    case 'discuss':
    case 'boards':
    case 'projects':
    case 'tickets': return (await import('./project-cli.js')).runProjectCommands(group, args);
    case 'bridges': return (await import('./peers-cli.js')).runBridges(args);
    case 'sessions': return (await import('./sessions-commands.js')).runSessions(args);
    case 'harness': return (await import('./harness-commands.js')).runHarness(args);
    case 'env': return (await import('./env-commands.js')).runEnv(args);
    case 'accounts': return (await import('./accounts-cli.js')).runAccounts(args);
    case 'security': return (await import('./security-cli.js')).runSecurity(args);
    case 'quota': return (await import('./quota-cli.js')).runQuotaCli(args);
    case 'status': return (await import('./coordination-cli.js')).runStatus(args);
    case 'board': return (await import('./coordination-cli.js')).runBoard(args);
    case 'events': return (await import('./coordination-cli.js')).runEvents(args);
    case 'attention': return (await import('./attention-cli.js')).runAttention(args);
    case 'brief': return (await import('./brief-cli.js')).runBrief(args);
    case 'worktrees': return (await import('./worktrees-cli.js')).runWorktrees(args);
    case 'plan': return (await import('./plan-cli.js')).runPlan(args);
    case 'setup': return (await import('./setup.js')).runSetup(args);
    default: console.error(`ftown: Unknown subcommand "${group}"`); console.error(usage()); return 1;
  }
}

if (isCliEntry(import.meta.url, process.argv[1])) {
  void executeCli(() => runFtown(process.argv.slice(2), undefined, true));
}
