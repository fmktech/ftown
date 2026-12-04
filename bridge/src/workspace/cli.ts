import { bindLedgerIdentity } from '../security/bridge/ledger-identity.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve, join } from 'node:path';
import { Command, CommanderError } from 'commander';
import { resolveDefaultDataDir, resolveFtownHome } from '../ftown-home.js';
import { privateHost, lanAddress, type PeerLanAddress } from '../peer-lan-address.js';
import { workspaceBrowserLink } from './browser-invitation.js';
import {
  exportWorkspaceState,
  importWorkspaceState,
  prepareWorkspaceHandoff,
  type WriterHandoff,
  readWorkspace,
  revokeWorkspaceMember,
  verifyWorkspaceState,
  workspaceRole,
  type WorkspaceBundle,
} from './authority.js';
import { registerWorkspaceCutoverCommands } from './cutover-commands.js';
import {
  acquireWorkspaceAwareBridgeInstance,
  assertWorkspaceCutoverEnrollmentAllowed,
  assertWorkspaceCutoverReady,
  assertWorkspaceCutoverRecoveryAllowed,
} from './cutover.js';
import { acceptWorkspaceHandoff, createPrivateFile, initializeWorkspace, recoverWorkspace } from './device.js';
import {
  approveWorkspaceJoin,
  cancelWorkspaceInvite,
  createWorkspaceInvite,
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
export async function runWorkspaceCli(argv: string[]): Promise<number> {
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
    .option('--role <role>', 'bridge, client, or browser', 'bridge')
    .option('--origin <origin>', 'Trusted HTTPS origin for a standard browser')
    .option('--host <private-ip>', 'Enrollment listener address')
    .option('--port <port>', 'Enrollment listener port')
    .option('--qr <file>', 'Write a local, owner-only standard browser invitation QR SVG')
    .option('--browser-gateway <https-origin>', 'Private browser gateway for a phone')
    .option('--browser-port <port>', 'Trusted browser-facing bridge port')
    .action(async (options) => {
      assertWorkspaceCutoverReady(dir());
      const role = workspaceRole.parse(options.role);
      if (options.qr && role !== 'browser') throw new Error('QR output requires a standard browser invitation');
      let browserPort: number | undefined;
      if (role === 'browser') {
        const pointer = join(resolveFtownHome(dir()), 'bridge.json');
        browserPort = Number(
          options.browserPort ?? (existsSync(pointer) ? JSON.parse(readFileSync(pointer, 'utf8')).port : 0),
        );
        if (!Number.isInteger(browserPort) || browserPort < 1 || browserPort > 65535)
          throw new Error('Start the enrollment bridge or provide --browser-port');
      }
      const invite = createWorkspaceInvite(dir(), { role, origin: options.origin });
      if (role === 'browser') {
        const url = workspaceBrowserLink(
          options.origin,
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
        print({
          inviteId: invite.inviteId,
          expiresAt: invite.expiresAt,
          url,
          ...(options.qr ? { qr: resolve(options.qr) } : {}),
        });
        return;
      }
      const locator = nativeLocator(
        {
          host: options.host ?? defaultHost(),
          port: Number(options.port ?? process.env.FTOWN_WORKSPACE_ENROLLMENT_PORT ?? DEFAULT_ENROLLMENT_PORT),
          workspaceId: invite.workspaceId,
          fingerprint: invite.writer.certFingerprint!,
        },
        invite.inviteId,
      );
      print({ inviteId: invite.inviteId, role, locator, secret: invite.secret, expiresAt: invite.expiresAt });
    });
  program
    .command('join <locator>')
    .description('Enroll this device using an independently obtained locator and invitation secret')
    .option('--role <role>', 'bridge or client', 'bridge')
    .option('--name <name>', 'Device label')
    .option('--lan <host:port>', 'Initial private peer address')
    .option('--secret-file <file>', 'Read the invitation secret from an owner-only file')
    .action(async (locator, opts) => {
      assertWorkspaceCutoverEnrollmentAllowed(dir());
      if (opts.role !== 'bridge' && opts.role !== 'client')
        throw new Error('Use a bridge or client invitation');
      const state = await joinNativeWorkspace(
        dir(),
        locator,
        await secretInput('Invitation secret', opts.secretFile),
        {
          role: opts.role,
          label: opts.name,
          lan: lanFlag(opts.lan),
          onPending: (code, id) => {
            console.error(
              'Compare ' +
                code +
                ' on both devices. On the enrollment bridge run: ftown approve ' +
                id +
                ' ' +
                code,
            );
          },
        },
      );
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
  workspace.hook('preAction', (_group, command) => {
    if (command.parent?.name() === 'cutover' || ['recover', 'import', 'transfer-in'].includes(command.name()))
      return;
    assertWorkspaceCutoverReady(dir());
  });
  workspace.command('status').action(() => print(readWorkspace(dir())));
  workspace.command('pending').action(() => print(listWorkspaceInvites(dir())));
  workspace.command('cancel <invite-id>').action((id) => cancelWorkspaceInvite(dir(), id));
  workspace
    .command('revoke <endpoint-id>')
    .requiredOption('--head <hash>', 'Expected head from workspace status')
    .action((id, opt) => print(revokeWorkspaceMember(dir(), id, opt.head)));
  workspace
    .command('export <file>')
    .description('Save a signed recovery checkpoint')
    .action((file) => {
      if (!createPrivateFile(resolve(file), JSON.stringify(exportWorkspaceState(dir()))))
        throw new Error('Checkpoint file already exists');
    });
  workspace
    .command('transfer-out <successor> <file>')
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
      const lock = await acquireWorkspaceAwareBridgeInstance(dir());
      try {
        assertWorkspaceCutoverRecoveryAllowed(dir(), checkpoint);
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
  }
}
