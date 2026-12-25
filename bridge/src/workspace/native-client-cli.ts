import { mkdir, lstat, realpath } from 'node:fs/promises';
import { homedir } from '../home.js';
import { join, resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { get, readWorkspace, transaction, workspaceExists } from './authority.js';
import { joinNativeWorkspace, parseNativeLocator } from './listener.js';
import { startNativeDashboard } from './native-client-dashboard.js';
import { DEFAULT_NATIVE_CLIENT_PORT, requestNativeBridge } from './native-client-protocol.js';

const defaultProfile = join(homedir(), '.ftown', 'native-client');

export async function ownerDirectory(path: string, create: boolean): Promise<string> {
  const dir = resolve(path);
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || typeof process.getuid !== 'function' || stat.uid !== process.getuid()) {
    throw new Error('Use an owner-only native client directory on a supported Unix host');
  }
  const canonical = await realpath(dir);
  for (const child of ['security', 'workspace-v3']) {
    const stat = await lstat(join(canonical, child)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (stat && (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid())) {
      throw new Error('Native client credential directory is unsafe');
    }
  }
  return canonical;
}

async function readSecret(fromPipe: boolean): Promise<string> {
  const input = process.stdin;
  if (fromPipe === Boolean(input.isTTY)) throw new Error('Enter the invitation secret at a terminal or use --secret-stdin with a private pipe');
  const wasRaw = input.isRaw;
  if (!fromPipe) {
    process.stderr.write('Invitation secret: ');
    input.setRawMode(true);
  }
  let secret = '';
  try {
    // Break on the first line. Raw mode keeps pasted or typed secrets out of the terminal history.
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      const line = Buffer.from(chunk).toString('ascii');
      for (const character of line) {
        if (character === '\x03' || character === '\x04') throw new Error('Enrollment cancelled');
        if (character === '\b' || character === '\x7f') secret = secret.slice(0, -1);
        else if (character === '\n' || character === '\r') return validateSecret(secret);
        else secret += character;
        if (secret.length > 64) throw new Error('Invalid invitation secret');
      }
    }
    return validateSecret(secret);
  } finally {
    if (!fromPipe) { input.setRawMode(wasRaw); process.stderr.write('\n'); }
    input.pause();
  }
}

function validateSecret(value: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid invitation secret');
  return value;
}

function parseTarget(value: string): PeerLanAddress {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(value);
  const address = { host: match?.[1] ?? match?.[2], port: Number(match?.[3]) };
  if (!lanAddress(address)) throw new Error('Use --target with a private IP and port, such as 192.168.1.5:47644');
  return address;
}

async function enrolledProfile(dataDir: string) {
  const directory = await ownerDirectory(dataDir, false);
  const snapshot = readWorkspace(directory);
  const identity = loadPeerPqIdentity(directory);
  const member = snapshot?.members.find(item => item.role === 'client' && item.certFingerprint === identity?.fingerprint256);
  if (!snapshot || !member) throw new Error('Run ftown client enroll with a native invitation');
  return { directory, snapshot, member };
}

export async function serveClientDashboard(directory: string, address: PeerLanAddress, bridgeId?: string): Promise<void> {
  const dashboard = await startNativeDashboard(operation => requestNativeBridge({ dataDir: directory, address, bridgeId, operation }));
  console.log(`Open the private FTown dashboard link in your browser:\n${dashboard.url}\nKeep this command running while using the dashboard.`);
  await new Promise<void>(resolve => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void dashboard.close().then(resolve);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

export function registerNativeClient(program: Command): void {
  const client = program.command('client').description('Enroll and open the local FTown dashboard for an installed client');
  client.command('enroll <locator>').description('Join a workspace with a native invitation')
    .option('--data-dir <directory>', 'Private native client directory', defaultProfile)
    .option('--label <label>', 'Name displayed when the owner approves this client')
    .option('--secret-stdin', 'Read the invitation secret from a private pipe')
    .action(async (locator: string, options: { dataDir: string; label?: string; secretStdin?: boolean }) => {
      parseNativeLocator(locator);
      const directory = await ownerDirectory(options.dataDir, true);
      if (workspaceExists(directory)) {
        const existing = getClientUpstream(directory);
        if (existing?.address) throw new Error('This native client profile is already enrolled');
      }
      const secret = await readSecret(!!options.secretStdin);
      const snapshot = await joinNativeWorkspace(directory, locator, secret, {
        role: 'client', label: options.label,
        onPending(comparison, inviteId) {
          console.log(`Compare ${comparison} on both devices. On the enrollment bridge run ftown approve ${inviteId} ${comparison}.`);
        },
      });
      console.log(`Enrolled in workspace ${snapshot.workspaceId}. Run ftown client dashboard to connect.`);
    });

  client.command('status').description('Show the enrolled profile and signed authorization deadline')
    .option('--data-dir <directory>', 'Private native client directory', defaultProfile)
    .action(async ({ dataDir }: { dataDir: string }) => {
      const { snapshot, member } = await enrolledProfile(dataDir);
      console.log(JSON.stringify({ workspaceId: snapshot.workspaceId, endpointId: member.id, policy: snapshot.policy,
        label: member.label, leaseExpiresAt: new Date(snapshot.leaseUntil).toISOString() }, null, 2));
    });

  client.command('dashboard').description('Open a private local dashboard for an enrolled bridge')
    .option('--data-dir <directory>', 'Private native client directory', defaultProfile)
    .option('--target <address:port>', 'Private network address of the bridge control listener')
    .option('--bridge-id <id>', 'Choose a bridge from the signed roster (default: enrollment bridge)')
    .action(async ({ dataDir, target, bridgeId }: { dataDir: string; target?: string; bridgeId?: string }) => {
      const { directory, snapshot } = await enrolledProfile(dataDir);
      const bridge = snapshot.members.find(member => member.role === 'bridge' && (bridgeId ? member.bridgeId === bridgeId : member.id === snapshot.writerId));
      if (!bridge) throw new Error('Bridge is missing from the signed workspace roster');
      const hint = bridge.lan?.host ?? (bridge.id === snapshot.writerId ? getClientUpstream(directory)?.address?.host : undefined);
      const address = target ? parseTarget(target) : { host: hint, port: DEFAULT_NATIVE_CLIENT_PORT };
      if (!lanAddress(address)) throw new Error('Pass --target with the private address and control port of the enrolled bridge');
      await serveClientDashboard(directory, address, bridgeId);
    });
}

function getClientUpstream(directory: string) {
  return transaction(directory, db => get<{ address?: { host?: string } }>(db, 'upstream'));
}

export async function runNativeClient(args: string[]): Promise<number> {
  const program = new Command('ftown').exitOverride();
  registerNativeClient(program);
  try { await program.parseAsync(['client', ...args], { from: 'user' }); return 0; }
  catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    console.error(`ftown client: ${error instanceof Error ? error.message : 'Client command failed'}`);
    return 1;
  }
}
