import { registerPeerPqCommands } from './peer-pq-cli.js';
import { Command, CommanderError } from 'commander';
import { readLocalPointer } from './local-pair-cli.js';
import { SecurityCommandError, apiResponse, securityCommand } from './cli-client.js';
import type { BridgeInvitation } from './security/protocol.js';
import type { BridgePointer } from './wire-types.js';

export const ACCOUNT_MANAGED_INVITE_MESSAGE = 'Browser access is managed by the workspace (account_managed). On the workspace writer, run ftown invite --role browser.';

/** A refusal whose own message is the explanation (not the generic "is the bridge running" line). */
class SecurityCliRefusal extends Error {}

/** The line printed for a security command the bridge refused: its typed code, explained when known. */
export function securityRefusalMessage(error: SecurityCommandError): string {
  if (error.code === 'account_managed') {
    return 'Browser access is managed by the workspace (account_managed). Use ftown workspace status or ftown workspace revoke on the writer.';
  }
  return `The bridge refused this security command: ${error.message}`;
}

export function invitationLink(invitation: BridgeInvitation, apiUrl: string): string {
  const url = new URL('/connect', apiUrl);
  url.hash = `invite=${encodeURIComponent(JSON.stringify(invitation))}`;
  return url.href;
}

/** A probe of the solo panel origin may take at most this long. */
const SOLO_PROBE_TIMEOUT_MS = 1500;

/** The one /api/security/info field that identifies whose panel answered; extra fields are ignored. */
type FrontInfo = { bridgeId?: unknown };

/**
 * A --solo bridge serves its panel on its own front origin (persisted in the
 * pointer as soloOrigin), so its invitation links belong there, not on the
 * hosted one. The origin is still verified to name THIS bridge: a stale or
 * wrong pointer must never hand the invitation to a different bridge's panel.
 */
export async function soloPanelOrigin(soloOrigin: string | undefined, bridgeId: string | undefined, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!soloOrigin || !bridgeId) return null;
  try {
    const response = await fetchImpl(new URL('/api/security/info', soloOrigin), { signal: AbortSignal.timeout(SOLO_PROBE_TIMEOUT_MS) });
    if (!response.ok) return null;
    const info = (await response.json()) as FrontInfo;
    return info.bridgeId === bridgeId ? soloOrigin : null;
  } catch { return null; }
}

/** Only a verified Solo panel serves private-key browser invitations. */
export async function invitationOrigin(pointer: BridgePointer, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (pointer.ownerId && !pointer.ownerId.startsWith('solo:')) throw new SecurityCliRefusal(ACCOUNT_MANAGED_INVITE_MESSAGE);
  if (!pointer.soloOrigin) throw new SecurityCliRefusal('Local CLI mode has no browser panel. For hosted browser access, enroll a workspace with ftown init or ftown join.');
  const origin = await soloPanelOrigin(pointer.soloOrigin, pointer.bridgeId, fetchImpl);
  if (!origin) throw new SecurityCliRefusal('Could not verify the Solo panel. Check that this Solo bridge and its panel are running.');
  return origin;
}

export async function runSecurity(argv: string[], send: typeof securityCommand = securityCommand,
  fetchImpl: typeof fetch = fetch, print: (line: string) => void = console.log): Promise<number> {
  const program = new Command().name('ftown security').description('Manage this bridge’s encrypted endpoint trust')
    .option('--data-dir <path>', 'Bridge instance data directory').exitOverride()
    .configureOutput({ writeOut: text => print(text) });
  registerPeerPqCommands(program, print);
  const pointer = () => readLocalPointer(program.opts().dataDir as string | undefined);
  program.command('invite').description('Create a one-use browser invitation (secret is printed only on this explicit request)')
    .option('--label <label>', 'Device label', 'Browser')
    .action(async options => {
      const current = pointer();
      const origin = await invitationOrigin(current, fetchImpl);
      const invite = await send(current, 'security_invite', { label: String(options.label) }) as unknown as BridgeInvitation;
      print(invitationLink(invite, origin));
    });
  program.command('devices').description('List locally approved encrypted endpoints').action(async () => {
    const result = await securityCommand(pointer(), 'security_devices'); print(JSON.stringify(result));
  });
  program.command('revoke <endpoint-id>').description('Revoke an endpoint on this bridge').action(async endpointId => {
    await securityCommand(pointer(), 'security_revoke', { endpointId: String(endpointId) }); print('Endpoint revoked.');
  });
  program.command('proxy').description('Run one encrypted local API request from bounded JSON on stdin').action(async () => {
    let bytes = 0; const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const data = Buffer.from(chunk); bytes += data.length;
      if (bytes > 1_048_576) throw new Error('Local request exceeds limit'); chunks.push(data);
    }
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    if (!request || Array.isArray(request) || Object.keys(request).some(key => !['method', 'path', 'body', 'timeoutMs'].includes(key))
      || typeof request.method !== 'string' || typeof request.path !== 'string'
      || !['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)
      || !request.path.startsWith('/api/')) throw new Error('Invalid local request');
    const timeout = request.timeoutMs ?? 60000;
    if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error('Invalid timeout');
    const caller = process.env.FTOWN_SESSION_ID;
    const result = await apiResponse(pointer(), request.method, request.path, request.body,
      caller ? { 'x-ftown-session-id': caller } : undefined, AbortSignal.timeout(timeout));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  });
  try { await program.parseAsync(['node', 'ftown-security', ...argv]); return 0; }
  catch (error) {
    if (error instanceof CommanderError) return error.code === 'commander.helpDisplayed' ? 0 : error.exitCode;
    if (error instanceof SecurityCliRefusal) { console.error(error.message); return 1; }
    if (error instanceof SecurityCommandError) { console.error(securityRefusalMessage(error)); return 1; }
    if (program.args[0] === 'pq' && error instanceof Error) { console.error(error.message); return 1; }
    console.error('Encrypted local security operation failed. Check that the bridge is running and setup is current.'); return 1;
  }
}
