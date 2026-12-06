import { bindLedgerIdentity, readLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve, join } from 'node:path';
import { Command, CommanderError } from 'commander';
import { EndpointIdCommand } from '../endpoint-id-command.js';
import { resolveDefaultDataDir, resolveFtownHome } from '../ftown-home.js';
import { privateHost, lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { workspaceBrowserBookmarkLink, workspaceBrowserLink } from './browser-invitation.js';
import {
  digest,
  exportWorkspaceState,
  importWorkspaceState,
  peerLedgerVersions,
  prepareWorkspaceHandoff,
  type WriterHandoff,
  readWorkspace,
  revokeAccountCredential,
  revokeWorkspaceMember,
  verifyWorkspaceState,
  workspaceRole,
  type WorkspaceBundle,
} from './authority.js';
import { registerWorkspaceCutoverCommands } from './cutover-commands.js';
import {
  acquireWorkspaceRecoveryInstance,
  assertWorkspaceCutoverEnrollmentAllowed,
  assertWorkspaceCutoverReady,
  assertWorkspaceCutoverRecoveryAllowed,
} from './cutover.js';
import {
  acceptWorkspaceHandoff,
  approveBridgeGrantRequest,
  writeBridgeGrantRequest,
  authorizeBrowserDevices,
  createPrivateFile,
  initializeWorkspace,
  recoverWorkspace,
} from './device.js';
import { createWorkspacePairingLink } from './pq/pairing-link.js';
import {
  approveWorkspaceJoin,
  cancelWorkspaceInvite,
  createWorkspaceInvite,
  setBrowserEnrollmentGrant,
  listWorkspaceInvites,
} from './enrollment.js';
import {
  DEFAULT_ENROLLMENT_PORT,
  joinNativeWorkspace,
  nativeLocator,
  refreshWorkspaceFromWriter,
  startWorkspaceEnrollmentListener,
} from './listener.js';

function lanFlag(value?: string): PeerLanAddress | undefined {
  if (!value) return undefined;
  const url = new URL('tcp://' + value);
  const address = { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 47641) };
  if (!lanAddress(address) || url.username || url.password || url.pathname || url.search || url.hash)
    throw new Error('Use --lan PRIVATE_IP:PORT');
  return address;
}
function defaultHost(): string {
  return (
    Object.values(networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === 'IPv4' && privateHost(i.address))?.address ?? '127.0.0.1'
  );
}
async function secretInput(prompt: string, file?: string): Promise<string> {
  if (file) {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 4096 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
      throw new Error('Secret file must be owner-only and at most 4 KiB');
    return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  }
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const c of process.stdin) {
      const b = Buffer.from(c);
      bytes += b.length;
      if (bytes > 4096) throw new Error('Input too long');
      chunks.push(b);
    }
    return Buffer.concat(chunks)
      .toString()
      .replace(/\r?\n$/, '');
  }
  process.stderr.write(prompt + ': ');
  const stdin = process.stdin;
  const previous = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let input = '';
      const done = (error?: Error) => {
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        error ? reject(error) : resolve(input);
      };
      const onEnd = () => done(new Error('Input ended'));
      const onData = (chunk: Buffer | string) => {
        for (const c of chunk.toString()) {
          if (c === '\r' || c === '\n') {
            done();
            return;
          }
          if (c === '\u0003') {
            done(new Error('Cancelled'));
            return;
          }
          if (c === '\u007f' || c === '\b') input = input.slice(0, -1);
          else input += c;
          if (input.length > 4096) {
            done(new Error('Input too long'));
            return;
          }
        }
      };
      stdin.on('data', onData);
      stdin.once('end', onEnd);
    });
  } finally {
    stdin.setRawMode(previous);
    stdin.pause();
    process.stderr.write('\n');
  }
}
async function withInterrupts<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('Remote enrollment cancelled'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try { return await action(controller.signal); }
  finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
export async function runWorkspaceCli(argv: string[], standalone = false): Promise<number> {
  let usedRemoteEnrollment = false;
  const program = new Command()
    .name('ftown')
    .exitOverride()
    .option('--data-dir <directory>', 'Select the local bridge data directory');
  const dir = () => resolve(program.opts().dataDir ?? process.env.FTOWN_DATA_DIR ?? resolveDefaultDataDir());
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  program
    .command('init')
    .description('Create a locally owned workspace')
    .option('--policy <mode>', 'strict or standard', 'strict')
    .option('--recovery-kit <file>', 'New owner-only encrypted recovery kit')
    .option('--passphrase-file <file>', 'Read the kit passphrase from an owner-only file')
    .option('--name <name>', 'Bridge name')
    .option('--lan <host:port>', 'Initial private peer address')
    .action(async (options) => {
      assertWorkspaceCutoverEnrollmentAllowed(dir());
      const current = readWorkspace(dir());
      if (current) {
        await bindLedgerIdentity(dir(), current.workspaceId);
        print(current);
        return;
      }
      if (!['strict', 'standard'].includes(options.policy)) throw new Error('Expected strict or standard');
      const kit = resolve(options.recoveryKit ?? join(process.cwd(), 'ftown-recovery.json'));
      const snapshot = await initializeWorkspace(
        dir(),
        kit,
        await secretInput('New recovery passphrase', options.passphraseFile),
        options.policy,
        { label: options.name, lan: lanFlag(options.lan) },
      );
      print({
        workspaceId: snapshot.workspaceId,
        writerId: snapshot.writerId,
        policy: snapshot.policy,
        recoveryKit: kit,
      });
    });
  program
    .command('invite')
    .description('Create a one-use enrollment invitation')
    .option('--json', 'Print the machine-readable invitation (automatic when output is piped)')
    .option('--role <role>', 'bridge, client, browser, or pq-browser (defaults to bridge)')
    .option('--origin <origin>', 'Trusted HTTPS dashboard origin (defaults to the running bridge’s API origin)')
    .option('--host <private-ip>', 'Enrollment listener address')
    .option('--port <port>', 'Enrollment listener port')
    .option('--qr <file>', 'Write a local, owner-only standard browser invitation QR SVG')
    .option('--browser-gateway <https-origin>', 'Private browser gateway for a phone')
    .option('--browser-port <port>', 'Trusted browser-facing bridge port')
    .option('--remote-request <file>', 'Opt in to remote enrollment for this native device request')
    .option('--broker <https-origin>', 'Signal broker origin for this remote invitation')
    .option('--out <file>', 'Write the remote invitation to a new owner-only file')
    .option('--resume <previous-invite>', 'Issue a fresh signal slot to retrieve a previously approved remote receipt')
    .option('--public-ice', 'Allow public STUN address discovery for this remote invitation')
    .action(async (options) => {
      assertWorkspaceCutoverReady(dir());
      const role = options.role === undefined ? undefined : workspaceRole.parse(options.role);
      if (options.remoteRequest) {
        if (role === 'browser' || role === 'pq-browser' || !options.broker || !options.out || options.origin || options.host || options.port ||
            options.qr || options.browserGateway || options.browserPort)
          throw new Error('Use a native role with --remote-request, --broker and --out');
        const { serveRemoteWorkspaceInvite } = await import('./remote-enrollment.js');
        usedRemoteEnrollment = true;
        await withInterrupts(signal => serveRemoteWorkspaceInvite(dir(), {
          role, request: resolve(options.remoteRequest), out: resolve(options.out), origin: options.broker,
          resume: options.resume ? resolve(options.resume) : undefined,
          publicIce: options.publicIce, signal,
          onReady(inviteId, expiresAt) {
            print({ inviteId, expiresAt, file: resolve(options.out) });
            console.error('Share the invitation file through your trusted channel. Keep this command running and approve in another terminal.');
          },
        }));
        return;
      }
      if (options.broker || options.out || options.resume || options.publicIce) throw new Error('Use --remote-request for remote enrollment');
      if (role === 'pq-browser' || (role === 'browser' && readWorkspace(dir())?.delegationVersion === 4)) {
        if (options.origin || options.browserGateway || options.browserPort || options.host || options.port)
          throw new Error('Browser device invitations use the authorized dashboard origin; remove --origin, --browser-gateway, --browser-port, --host and --port');
        const invite = createWorkspaceInvite(dir(), { role: 'pq-browser' });
        const state = readWorkspace(dir());
        if (!state?.rendezvousNamespace || state.workspaceId !== invite.workspaceId) {
          cancelWorkspaceInvite(dir(), invite.inviteId);
          throw new Error('This workspace has no rendezvous namespace. Transfer or reissue its writer before inviting browser devices.');
        }
        const url = createWorkspacePairingLink({
          version: 1,
          workspaceId: invite.workspaceId,
          namespace: state.rendezvousNamespace,
          writerId: invite.writer.id,
          writerKeyDigest: digest(Buffer.from(invite.writer.publicKey, 'base64url')),
          inviteId: invite.inviteId,
          secret: invite.secret,
          expiresAt: invite.expiresAt,
          origin: invite.origin!,
        });
        if (options.qr) {
          try {
            const { writeWorkspaceInviteQr } = await import('./browser-qr.js');
            await writeWorkspaceInviteQr(resolve(options.qr), url);
          } catch (error) {
            cancelWorkspaceInvite(dir(), invite.inviteId);
            throw error;
          }
        }
        if (process.stdout.isTTY && !options.json) {
          console.log(`Open this private link in the browser you want to enroll:\n${url}`);
          if (options.qr) console.log(`QR code: ${resolve(options.qr)}`);
          console.log(`Invitation ID: ${invite.inviteId}. When the browser shows a code, compare it with ftown workspace pending and run: ftown approve ${invite.inviteId} <code>`);
          return;
        }
        print({
          inviteId: invite.inviteId,
          role: invite.role,
          expiresAt: invite.expiresAt,
          url,
          ...(options.qr ? { qr: resolve(options.qr) } : {}),
        });
        return;
      }
      if (options.qr && role !== 'browser') throw new Error('QR output requires a standard browser invitation');
      let browserPort: number | undefined;
      let browserOrigin: string | undefined = options.origin;
      if (role === 'browser') {
        const pointer = join(resolveFtownHome(dir()), 'bridge.json');
        const running = (!options.browserPort || !browserOrigin) && existsSync(pointer)
          ? JSON.parse(readFileSync(pointer, 'utf8')) : undefined;
        browserPort = Number(options.browserPort ?? running?.port);
        if (!browserOrigin && typeof running?.apiUrl === 'string') browserOrigin = new URL(running.apiUrl).origin;
        if (!Number.isInteger(browserPort) || browserPort < 1 || browserPort > 65535)
          throw new Error('Start the enrollment bridge or provide --browser-port');
      }
      const invite = createWorkspaceInvite(dir(), { role: role ?? 'bridge', origin: browserOrigin });
      if (role === 'browser') {
        const url = workspaceBrowserLink(
          browserOrigin!,
          browserPort!,
          invite,
          options.browserGateway ?? process.env.FTOWN_WORKSPACE_BROWSER_ORIGIN,
        );
        if (options.qr) {
          try {
            const { writeWorkspaceInviteQr } = await import('./browser-qr.js');
            await writeWorkspaceInviteQr(resolve(options.qr), url);
          } catch (error) {
            cancelWorkspaceInvite(dir(), invite.inviteId);
            throw error;
          }
        }
        if (process.stdout.isTTY && !options.json) {
          console.log(`Open this private link in the browser you want to enroll:\n${url}`);
          if (options.qr) console.log(`QR code: ${resolve(options.qr)}`);
          console.log(`Invitation ID: ${invite.inviteId}. Compare the code on the enrollment bridge before approving.`);
          return;
        }
        print({
          inviteId: invite.inviteId,
          expiresAt: invite.expiresAt,
          url,
          ...(options.qr ? { qr: resolve(options.qr) } : {}),
        });
        return;
      }
      const interactive = process.stdout.isTTY && !options.json;
      const locator = nativeLocator(
        {
          host: options.host ?? defaultHost(),
          port: Number(options.port ?? process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT ?? DEFAULT_ENROLLMENT_PORT),
          workspaceId: invite.workspaceId,
          fingerprint: invite.writer.certFingerprint!,
        },
        invite.inviteId,
        interactive ? 'cli' : 'https',
      );
      if (interactive) {
        const command = invite.role === 'client' ? 'ftown client enroll' : 'ftown join';
        console.log(`Run this command in a terminal on the joining computer:\n  ${command} '${locator}'`);
        console.log(`At the secret prompt, paste this one-use secret:\n  ${invite.secret}`);
        console.log('Share the secret privately. Compare the codes on both computers before approving.');
        if (invite.role === 'client') console.log('After approval, run ftown client dashboard and open the browser link it prints.');
        else console.log('After approval, run ftown start on the new bridge.');
        return;
      }
      print({ inviteId: invite.inviteId, role: invite.role, locator, secret: invite.secret, expiresAt: invite.expiresAt });
    });
  program
    .command('join <locator>')
    .description('Enroll this device using an independently obtained locator and invitation secret')
    .option('--lan-only', 'Enroll a bridge without a hosted rendezvous grant')
    .option('--role <role>', 'bridge or client (defaults to the invitation role for remote enrollment)')
    .option('--name <name>', 'Device label')
    .option('--lan <host:port>', 'Initial private peer address')
    .option('--secret-file <file>', 'Read the invitation secret from an owner-only file')
    .option('--remote', 'Use a private remote invitation file and opt in to its signal broker')
    .option('--public-ice', 'Allow public STUN address discovery for remote enrollment')
    .action(async (locator, opts) => {
      assertWorkspaceCutoverEnrollmentAllowed(dir());
      if (opts.role && opts.role !== 'bridge' && opts.role !== 'client')
        throw new Error('Use a bridge or client invitation');
      if (opts.role === 'client' && opts.lanOnly) throw new Error('--lan-only is for bridge enrollment');
      const options = {
        lanOnly: opts.lanOnly,
        role: opts.role as 'bridge' | 'client' | undefined,
        label: opts.name,
        lan: lanFlag(opts.lan),
        onPending(code: string, id: string) {
          console.error('Compare ' + code + ' on both devices. On the enrollment bridge run: ftown approve ' + id + ' ' + code);
        },
      };
      if (opts.remote && opts.secretFile) throw new Error('The remote invitation file contains the enrollment secret');
      if (!opts.remote && opts.publicIce) throw new Error('Use --remote to allow public ICE during enrollment');
      const state = opts.remote
        ? await withInterrupts(async signal => {
          const { joinRemoteWorkspace } = await import('./remote-enrollment.js');
          usedRemoteEnrollment = true;
          return joinRemoteWorkspace(dir(), resolve(locator), { ...options, publicIce: opts.publicIce, signal });
        })
        : await joinNativeWorkspace(dir(), locator, await secretInput('Invitation secret', opts.secretFile), options);
      print({ workspaceId: state.workspaceId, revision: state.revision, policy: state.policy });
    });
  program
    .command('approve <invite-id> <comparison>')
    .description('Approve a locally reviewed enrollment')
    .option('--head <hash>', 'Require the reviewed roster head')
    .action((id, comparison, options) => {
      assertWorkspaceCutoverReady(dir());
      print(approveWorkspaceJoin(dir(), id, comparison, options.head));
    });
  const workspace = program
    .command('workspace')
    .description('Inspect workspace membership, recovery and synchronization');
  registerWorkspaceCutoverCommands(workspace.command('cutover'), dir);
  const reenroll = workspace.command('reenroll').description('Replace a bridge identity revoked by workspace recovery');
  reenroll.command('stage <locator>')
    .requiredOption('--checkpoint <file>', 'Signed checkpoint from the recovered enrollment bridge')
    .requiredOption('--expect-workspace <id>', 'Independently reviewed workspace ID')
    .requiredOption('--expect-head <hash>', 'Independently reviewed recovery head')
    .option('--secret-file <file>', 'Owner-only invitation secret file')
    .option('--name <name>', 'Replacement device label')
    .option('--lan <host:port>', 'Private peer listener')
    .action(async (locator, opts) => {
      const {stageWorkspaceReenrollment} = await import('./reenroll.js');
      if (statSync(opts.checkpoint).size > 32 * 1024 * 1024) throw new Error('Checkpoint too large');
      const checkpoint = JSON.parse(readFileSync(opts.checkpoint, 'utf8')) as WorkspaceBundle;
      print(await withInterrupts(signal => stageWorkspaceReenrollment(dir(), locator, checkpoint,
        {workspaceId: opts.expectWorkspace, head: opts.expectHead}, () => secretInput('Invitation secret', opts.secretFile),
        {label:opts.name,lan:lanFlag(opts.lan),signal,onPending(code,id) {
          console.error('Compare ' + code + ' on both devices. On the enrollment bridge run: ftown approve ' + id + ' ' + code);
        }})));
    });
  reenroll.command('commit').requiredOption('--approve <hash>', 'Exact digest displayed by stage')
    .action(async opt => print(await (await import('./reenroll.js')).commitWorkspaceReenrollment(dir(), opt.approve)));
  workspace.hook('preAction', (_group, command) => {
    if (['cutover', 'reenroll'].includes(command.parent?.name() ?? '') || ['recover', 'import', 'transfer-in', 'remote-request'].includes(command.name()))
      return;
    assertWorkspaceCutoverReady(dir());
  });
  workspace.command('status').action(() => print(readWorkspace(dir())));
  workspace.command('browser-bookmark')
    .description('Print a bookmark for this workspace browser gateway')
    .requiredOption('--origin <https-origin>', 'Enrolled dashboard origin')
    .option('--gateway <https-origin>', 'Private HTTPS address for this bridge')
    .action(async ({ origin, gateway }: { origin: string; gateway?: string }) => {
      const dataDir = dir();
      assertWorkspaceCutoverReady(dataDir);
      const [state, bound] = await Promise.all([readWorkspace(dataDir), readLedgerIdentity(dataDir)]);
      if (!state || state.policy !== 'standard' || state.leaseUntil <= Date.now() || bound?.accountId !== state.workspaceId
        || !state.members.some(member => member.role === 'browser' && member.origin === origin))
        throw new Error('No active standard workspace browser is enrolled for this dashboard origin');
      const member = state.members.find(member => member.role === 'bridge' && member.id === bound.endpointId);
      if (member?.endpoint.publicKey !== bound.endpointPublicKey || member?.authPublicKey !== bound.authPublicKey)
        throw new Error('The local identity is not an active workspace bridge');
      const gatewayOrigin = gateway ?? process.env.FTOWN_WORKSPACE_BROWSER_ORIGIN ?? member.browserGatewayOrigin;
      if (!gatewayOrigin) throw new Error('Provide the private HTTPS gateway origin with --gateway');
      print({ bridgeId: member.bridgeId, url: workspaceBrowserBookmarkLink(origin,
        { workspaceId: state.workspaceId, endpointId: member.id, gatewayOrigin }) });
    });
  workspace.command('pending').action(() => print(listWorkspaceInvites(dir())));
  const browserDevices = workspace
    .command('browser-devices')
    .description('Let browsers enroll their own post-quantum device keys');
  browserDevices
    .command('authorize')
    .description('Reissue the writer delegation with the trusted dashboard origin for browser devices')
    .requiredOption('--origin <origin>', 'HTTPS dashboard origin that owns the account passkeys')
    .requiredOption('--recovery-kit <file>', 'Encrypted recovery kit for this workspace')
    .option('--passphrase-file <file>', 'Read the kit passphrase from an owner-only file')
    .option(
      '--acknowledge <endpoint-id>',
      'Proceed although this device has not confirmed it can read the updated ledger (repeatable)',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .action(async (opts) => {
      const state = await authorizeBrowserDevices(
        dir(),
        resolve(opts.recoveryKit),
        await secretInput('Recovery passphrase', opts.passphraseFile),
        { origin: opts.origin, acknowledge: opts.acknowledge },
      );
      print({
        workspaceId: state.workspaceId,
        generation: state.generation,
        head: state.head,
        origin: state.browserDevices?.origin,
      });
    });
  new EndpointIdCommand(browserDevices, 'grant-enrollment', '<endpoint-id>')
    .description('Allow this browser installation to approve additional devices for its account on this local writer')
    .action(endpointId => {
      assertWorkspaceCutoverReady(dir());
      setBrowserEnrollmentGrant(dir(), endpointId, true);
      print({ endpointId, granted: true });
    });
  new EndpointIdCommand(browserDevices, 'revoke-enrollment', '<endpoint-id>')
    .description('Remove this browser installation’s additional-device enrollment authority on this local writer')
    .action(endpointId => {
      setBrowserEnrollmentGrant(dir(), endpointId, false);
      print({ endpointId, granted: false });
    });
  browserDevices.command('request-grant <file>')
    .description('Sign a hosted rendezvous grant request on this enrolled bridge')
    .action(async file => print(await writeBridgeGrantRequest(dir(), resolve(file))));
  browserDevices.command('approve-grant <file>')
    .description('Authorize an enrolled bridge’s signed grant on the workspace writer')
    .requiredOption('--recovery-kit <file>', 'Encrypted recovery kit for this workspace')
    .option('--passphrase-file <file>', 'Read the recovery passphrase from an owner-only file')
    .action(async (file, opts) => {
      const state = approveBridgeGrantRequest(dir(), resolve(file), resolve(opts.recoveryKit),
        await secretInput('Recovery passphrase', opts.passphraseFile));
      print({ workspaceId: state.workspaceId, generation: state.generation, head: state.head });
    });
  browserDevices.command('status').action(() => {
    const state = readWorkspace(dir());
    if (!state) throw new Error('Workspace not initialized');
    const versions = peerLedgerVersions(dir());
    print({
      authorized: !!state.browserDevices,
      ...(state.browserDevices ? { origin: state.browserDevices.origin } : {}),
      devices: state.members
        .filter((m) => m.role === 'bridge' || m.role === 'client')
        .map((m) => ({
          endpointId: m.id,
          label: m.label,
          role: m.role,
          ...(m.id === state.writerId ? { writer: true } : {}),
          ...(m.role === 'bridge' ? { hostedBrowserGrant: !!m.rendezvousGrantDigest } : {}),
          ledgerVersion: versions[m.id]?.version ?? null,
          observedAt: versions[m.id] ? new Date(versions[m.id].at).toISOString() : null,
        })),
    });
  });
  workspace.command('accounts').action(() => {
    const state = readWorkspace(dir());
    if (!state) throw new Error('Workspace not initialized');
    print(
      state.accounts.map((account) => ({
        id: account.id,
        credentials: account.credentials.map((c) => c.credentialId),
        revokedCredentials: account.revokedCredentials.length,
        devices: state.members.filter((m) => m.role === 'pq-browser' && m.account === account.id).map((m) => m.id),
      })),
    );
  });
  workspace
    .command('account-credential-revoke <account-id> <credential-id>')
    .requiredOption('--head <hash>', 'Expected head from workspace status')
    .action((account, credentialId, opt) => print(revokeAccountCredential(dir(), account, credentialId, opt.head)));
  workspace.command('remote-request <file>')
    .description('Save the public native keys for an independently shared remote enrollment request')
    .action(async file => {
      assertWorkspaceCutoverEnrollmentAllowed(dir());
      const { createRemoteEnrollmentRequest } = await import('./remote-enrollment.js');
      await createRemoteEnrollmentRequest(dir(), resolve(file));
    });
  workspace.command('cancel <invite-id>').action((id) => cancelWorkspaceInvite(dir(), id));
  new EndpointIdCommand(workspace, 'revoke', '<endpoint-id>')
    .requiredOption('--head <hash>', 'Expected head from workspace status')
    .action((id, opt) => print(revokeWorkspaceMember(dir(), id, opt.head)));
  workspace
    .command('export <file>')
    .description('Save a signed recovery checkpoint')
    .action((file) => {
      if (!createPrivateFile(resolve(file), JSON.stringify(exportWorkspaceState(dir()))))
        throw new Error('Checkpoint file already exists');
    });
  new EndpointIdCommand(workspace, 'transfer-out', '<successor> <file>')
    .description('Freeze the current writer and save its signed handoff for this enrolled successor')
    .action((id, file) => {
      const handoff = prepareWorkspaceHandoff(dir(), id);
      if (!createPrivateFile(resolve(file), JSON.stringify(handoff)))
        throw new Error('Handoff file already exists; for a new copy choose a new path');
      print({ frozen: true, successor: id, head: handoff.head });
    });
  workspace
    .command('transfer-in <handoff>')
    .requiredOption('--recovery-kit <file>')
    .option('--passphrase-file <file>')
    .description('Activate this designated successor using the encrypted recovery authority')
    .action(async (file, opts) => {
      if (statSync(file).size > 32 * 1024 * 1024) throw new Error('Handoff too large');
      const handoff = JSON.parse(readFileSync(file, 'utf8')) as WriterHandoff;
      assertWorkspaceCutoverRecoveryAllowed(dir(), handoff.checkpoint);
      print(
        await acceptWorkspaceHandoff(
          dir(),
          opts.recoveryKit,
          await secretInput('Recovery passphrase', opts.passphraseFile),
          handoff,
        ),
      );
    });
  workspace
    .command('import <file>')
    .description('Import a signed checkpoint for the existing workspace')
    .action((file) => {
      if (statSync(file).size > 32 * 1024 * 1024) throw new Error('Checkpoint too large');
      const checkpoint = JSON.parse(readFileSync(file, 'utf8')) as WorkspaceBundle;
      assertWorkspaceCutoverRecoveryAllowed(dir(), checkpoint);
      print(importWorkspaceState(dir(), checkpoint));
    });
  workspace
    .command('recover')
    .description('Authorize a replacement writer and invalidate prior member grants')
    .requiredOption('--recovery-kit <file>')
    .requiredOption('--checkpoint <file>', 'Independently saved signed state')
    .requiredOption('--expect-workspace <id>', 'Independently approved workspace ID')
    .requiredOption('--expect-generation <number>', 'Independently approved checkpoint generation')
    .requiredOption('--expect-revision <number>', 'Independently approved checkpoint revision')
    .requiredOption('--expect-head <hash>', 'Independently approved checkpoint head')
    .option('--passphrase-file <file>')
    .option('--name <name>')
    .option('--lan <host:port>')
    .action(async (opts) => {
      if (statSync(opts.checkpoint).size > 32 * 1024 * 1024) throw new Error('Checkpoint too large');
      const checkpoint = JSON.parse(readFileSync(opts.checkpoint, 'utf8')) as WorkspaceBundle;
      const expected = verifyWorkspaceState(checkpoint, opts.expectWorkspace);
      if (
        String(expected.generation) !== opts.expectGeneration ||
        String(expected.revision) !== opts.expectRevision ||
        expected.head !== opts.expectHead
      ) {
        throw new Error(
          'Recovery checkpoint does not match the independently approved generation, revision, and head',
        );
      }
      const lock = await acquireWorkspaceRecoveryInstance(dir(), checkpoint);
      try {
        print(
          await recoverWorkspace(
            dir(),
            opts.recoveryKit,
            await secretInput('Recovery passphrase', opts.passphraseFile),
            checkpoint,
            { label: opts.name, lan: lanFlag(opts.lan) },
          ),
        );
      } finally {
        lock.close();
      }
    });
  workspace.command('sync').action(async () => print({ changed: await refreshWorkspaceFromWriter(dir()) }));
  workspace
    .command('writer')
    .description('Run native enrollment and state sync under a dedicated Unix account')
    .requiredOption('--host <private-ip>', 'Private LAN or VPN listen address')
    .option('--port <port>', 'Enrollment listener port')
    .option('--browser-relay <origin>', 'Serve browser pairing through the workspace relay broker')
    .action(async (opts) => (await import('./writer-only.js')).runWorkspaceWriter(dir(), opts));
  workspace
    .command('owner')
    .description('Issue native invitations and review approvals in a local terminal')
    .requiredOption('--host <private-ip>', 'Address used in invitations')
    .option('--port <port>', 'Enrollment listener port used in invitations')
    .action(async (opts) =>
      (await import('./writer-only.js')).runWorkspaceOwnerMenu(opts, (args) =>
        runWorkspaceCli(['--data-dir', dir(), ...args]),
      ),
    );
  workspace
    .command('serve')
    .description('Serve only signed workspace state and enrollment requests')
    .option('--port <port>')
    .option('--host <ip>')
    .action(async (opts) => {
      const handle = await startWorkspaceEnrollmentListener(dir(), {
        host: opts.host,
        port: opts.port === undefined ? undefined : Number(opts.port),
      });
      print({ port: handle.port });
      await new Promise<void>((resolve) => {
        const stop = () => {
          handle.close();
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });
  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError && e.code === 'commander.helpDisplayed') return 0;
    throw e;
  } finally {
    if (standalone && usedRemoteEnrollment) {
      // A lost SCTP close event can leave native callback handles alive after
      // the command prints its result. Only the CLI owns the whole addon.
      try { (await import('node-datachannel')).cleanup(); }
      catch { /* A native cleanup error does not undo a durable receipt. */ }
    }
  }
}
