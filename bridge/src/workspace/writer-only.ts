import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { privateHost } from '../peer-lan-address.js';
import { loadPeerPqIdentity } from '../peer-pq-identity.js';
import { activeWriter, exportWorkspaceState, readWorkspace, transaction, workspaceExists } from './authority.js';
import { acquireReadyWorkspaceBridgeInstance } from './cutover.js';
import { createPrivateFile } from './device.js';
import { DEFAULT_ENROLLMENT_PORT, startWorkspaceEnrollmentListener } from './listener.js';

import { startBrowserRelay } from './browser-relay.js';
import { WorkspaceRendezvous } from './rendezvous.js';

type WriterAddress = { host: string; port?: string };

function enrollmentAddress(options: WriterAddress, minimumPort: number): { host: string; port: number } {
  const host = options.host;
  const port = Number(options.port ?? process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT ?? DEFAULT_ENROLLMENT_PORT);
  if (!privateHost(host) || !Number.isInteger(port) || port < minimumPort || port > 65535) {
    throw new Error('Use --host with a private IP and --port with a valid enrollment port');
  }
  return { host, port };
}

/** Serve the existing native enrollment protocol without starting the bridge application. */
export async function runWorkspaceWriter(dataDir: string, options: WriterAddress & { browserRelay?: string }): Promise<void> {
  const address = enrollmentAddress(options, 0);
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error('Run the enrollment writer under a dedicated non-root Unix account');
  const privateDirectory = (path: string) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
      throw new Error(`Use an existing owner-only workspace directory: ${path}`);
    }
  };
  privateDirectory(dataDir);
  const directory = realpathSync(dataDir);
  const initializeWriter = 'Initialize or restore this directory as the enrollment writer for a strict workspace';
  if (!workspaceExists(directory)) throw new Error(initializeWriter);
  privateDirectory(join(directory, 'security'));
  privateDirectory(join(directory, 'workspace-v3'));
  const instance = await acquireReadyWorkspaceBridgeInstance(directory, { allowWriterOnly: true });
  try {
    const state = readWorkspace(directory);
    const identity = loadPeerPqIdentity(directory);
    if (!state || state.policy !== 'strict' || !identity || !state.members.some(member =>
      member.id === state.writerId && member.role === 'bridge' && member.certFingerprint === identity.fingerprint256)) {
      throw new Error(initializeWriter);
    }
    transaction(directory, activeWriter);
    exportWorkspaceState(directory);

    const listener = await startWorkspaceEnrollmentListener(directory, address);
    let renewal: NodeJS.Timeout | undefined;
    let relayTimer: NodeJS.Timeout | undefined;
    let relay: ReturnType<typeof startBrowserRelay> | undefined;
    let grants: WorkspaceRendezvous | undefined;
    try {
      if (options.browserRelay) {
        const snapshot = () => {
          const roster = readWorkspace(directory);
          if (!roster) throw new Error('Workspace unavailable');
          return roster;
        };
        grants = new WorkspaceRendezvous({ dataDir: directory, memberId: state.writerId, snapshot, signingKey: identity.key,
          localOnly: false, brokerOrigin: options.browserRelay, linked: () => [],
          accept: async () => { throw new Error('Pairing only'); }, introduce: async () => { throw new Error('Pairing only'); } });
        relay = startBrowserRelay({ dataDir: directory, memberId: state.writerId, brokerOrigin: options.browserRelay, pairingOnly: true,
          refreshMemberGrants: () => grants!.refreshGrants(), application: { rpc: async () => ({ status: 403 }), openSocket: () => null } });
        // Approval can add a device between ticks, even if its invitation has already gone away.
        relayTimer = setInterval(() => { relay!.tick(); void grants!.refreshGrants().catch(() => {}); }, 1000);
      }
      createPrivateFile(join(directory, 'workspace-v3', 'writer-only'), 'writer-only\n');
      renewal = setInterval(() => {
        try { exportWorkspaceState(directory); }
        catch (error) { console.error('Workspace lease renewal failed:', (error as Error).message); }
      }, 15_000);
      await new Promise<void>(resolve => {
        const stop = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        console.log(JSON.stringify({ host: address.host, port: listener.port, workspaceId: state.workspaceId }));
      });
    } finally {
      clearInterval(renewal); clearInterval(relayTimer); relay?.close(); grants?.close();
      listener.close();
    }
  } finally {
    instance.close();
  }
}

/** Offer the existing owner-side commands from a local terminal. */
export async function runWorkspaceOwnerMenu(
  options: WriterAddress,
  run: (args: string[]) => Promise<number>,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Open the workspace owner menu in a local terminal');
  const { host, port } = enrollmentAddress(options, 1);
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const lines = terminal[Symbol.asyncIterator]();
  const read = async (prompt: string) => {
    terminal.setPrompt(prompt);
    terminal.prompt();
    return (await lines.next()).value?.trim();
  };
  try {
    for (;;) {
      console.log('\n1. Add bridge\n2. Connect client\n3. Pending approvals\n0. Exit');
      const choice = await read('Choose an action: ');
      if (choice === undefined || choice === '0') return;
      try {
        if (choice === '1' || choice === '2') {
          await run(['invite', '--role', choice === '1' ? 'bridge' : 'client', '--host', host, '--port', String(port)]);
        } else if (choice === '3') {
          if (await run(['workspace', 'pending']) !== 0) continue;
          const id = await read('Invitation ID to approve (Enter to return): ');
          if (!id) continue;
          const code = await read('Comparison code shown on the joining device: ');
          if (code) await run(['approve', id, code]);
        }
      } catch (error) {
        console.error((error as Error).message);
      }
    }
  } finally {
    terminal.close();
  }
}
