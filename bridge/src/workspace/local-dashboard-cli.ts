import { X509Certificate } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { join, resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { acquireBridgeInstance } from '../bridge-instance.js';
import { resolveDefaultDataDir } from '../ftown-home.js';
import { lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { bindLedgerIdentity, readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { activeWriter, exportWorkspaceState, get, importWorkspaceState, put, readWorkspace, transaction } from './authority.js';
import { assertWorkspaceDashboardAllowed } from './cutover.js';
import { localWorkspaceMember } from './device.js';
import { approveWorkspaceJoin, createWorkspaceInvite } from './enrollment.js';
import { handleNativeJoinRequest, joinNativeWorkspaceWithTransport } from './listener.js';
import { ownerDirectory, serveClientDashboard } from './native-client-cli.js';
import { requestNativeBridge } from './native-client-protocol.js';
import { connectNativeTls } from './native-client-tls.js';

async function confirmEnrollment(): Promise<void> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Use --enroll-local to approve the first local dashboard enrollment.');
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question('Enroll a native dashboard client for this OS account with session read and control access? [y/N] ');
    if (!/^(?:y|yes)$/i.test(answer.trim())) throw new Error('Local dashboard enrollment cancelled');
  } finally { prompt.close(); }
}

async function dashboard(dir: string, enroll: boolean): Promise<void> {
  assertWorkspaceDashboardAllowed(dir);
  const roster = readWorkspace(dir);
  const self = roster?.members.find(member => member.id === roster.writerId);
  if (!roster || !self?.bridgeId || self.certFingerprint !== loadPeerPqIdentity(dir)?.fingerprint256) {
    throw new Error('Run ftown dashboard on the workspace enrollment bridge. On another computer use ftown client enroll.');
  }
  const address = transaction(dir, db => {
    activeWriter(db);
    return get<PeerLanAddress & { endpointId: string }>(db, 'nativeControlAddress');
  });
  if (!address || address.endpointId !== self.id || !lanAddress(address)) throw new Error('Start the updated workspace bridge before opening its dashboard.');

  const profile = await ownerDirectory(join(dir, 'workspace-v3', 'local-dashboard-client'), true);
  const lock = await acquireBridgeInstance(profile);
  try {
    const saved = transaction(dir, db => get<string>(db, 'localDashboardEndpoint'));
    if (saved && roster.revoked.includes(saved)) throw new Error('This local dashboard client has been revoked.');
    if (!saved && !enroll) await confirmEnrollment();
    if (saved && ((await readLedgerIdentity(profile))?.endpointId !== saved || !loadPeerPqIdentity(profile))) {
      throw new Error('Restore the original local dashboard client profile.');
    }
    const client = await localWorkspaceMember(profile, roster.workspaceId, { role: 'client', label: 'Local dashboard' });
    const existing = roster.members.find(member => member.id === client.id);
    if (existing) {
      if (existing.role !== 'client' || existing.publicKey !== client.publicKey || existing.certFingerprint !== client.certFingerprint) {
        throw new Error('Local dashboard client credentials do not match the enrolled device.');
      }
      // Also completes a local enrollment interrupted immediately after approval.
      importWorkspaceState(profile, exportWorkspaceState(dir), roster.workspaceId);
      await bindLedgerIdentity(profile, roster.workspaceId);
    } else {
      const identity = loadPeerPqIdentity(profile)!;
      // A crashed or stopped bridge may have left its last listener address on disk.
      try {
        const { socket } = await connectNativeTls(address, identity, self.certFingerprint!);
        socket.destroy();
      } catch (cause) { throw new Error('Start the workspace bridge before enrolling the local dashboard.', { cause }); }
      if (!saved) transaction(dir, db => put(db, 'localDashboardEndpoint', client.id));
      const invite = createWorkspaceInvite(dir, { role: 'client' });
      const cert = new X509Certificate(identity.cert);
      // This invitation and its proof stay in this process. The browser only receives a local unlock URL.
      await joinNativeWorkspaceWithTransport(profile, invite, invite.secret,
        async (route, body) => handleNativeJoinRequest(dir, route, body, cert), {
          role: 'client', label: client.label,
          onPending: (code, id) => { approveWorkspaceJoin(dir, id, code); },
        });
    }
  } finally { lock.close(); }

  // Confirm that the published listener is reachable and accepts this client before displaying the link.
  await requestNativeBridge({ dataDir: profile, bridgeId: self.bridgeId, address, operation: { operation: 'sessions' } });
  await serveClientDashboard(profile, address, self.bridgeId);
}

export async function runLocalDashboard(args: string[]): Promise<number> {
  const program = new Command('ftown dashboard').exitOverride()
    .description('Open this workspace writer’s local browser dashboard')
    .option('--data-dir <directory>', 'Workspace bridge data directory')
    .option('--enroll-local', 'Approve first enrollment of this OS account’s native dashboard client')
    .action(async options => dashboard(resolve(options.dataDir ?? process.env.FTOWN_DATA_DIR ?? resolveDefaultDataDir()), Boolean(options.enrollLocal)));
  try { await program.parseAsync(args, { from: 'user' }); return 0; }
  catch (error) { if (error instanceof CommanderError) return error.exitCode; throw error; }
}
