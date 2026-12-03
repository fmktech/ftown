import { registerPeerPqCommands } from './peer-pq-cli.js';
import { Command, CommanderError } from 'commander';
import { readLocalPointer } from './local-pair-cli.js';
import { SecurityCommandError, apiResponse, securityCommand } from './cli-client.js';
import type { BridgeInvitation } from './security/protocol.js';

/** Printed instead of an invitation by an account bridge: its browsers come only from the passkey ledger (account_managed). */
export const ACCOUNT_MANAGED_INVITE_MESSAGE = 'This computer belongs to your ftown account (account_managed): browsers sign in with your passkey and '
  + 'appear in Security, so invitations are only for --local and --solo bridges.';

/** A refusal whose own message is the explanation (not the generic "is the bridge running" line). */
class SecurityCliRefusal extends Error {}

/** The line printed for a security command the bridge refused: its typed code, explained when known. */
export function securityRefusalMessage(error: SecurityCommandError): string {
  if (error.code === 'account_managed') {
    return 'This computer belongs to your ftown account (account_managed): its browsers come from your passkey ledger; add or remove them in Security.';
  }
  return `The bridge refused this security command: ${error.message}`;
}

/** An account bridge's pointer names its accountId as owner; Solo and --local name `solo:<bridgeId>`. */
function accountManaged(ownerId: string | undefined): boolean {
  return typeof ownerId === 'string' && ownerId.length > 0 && !ownerId.startsWith('solo:');
}

export function invitationLink(invitation: BridgeInvitation, apiUrl = 'https://ftown.ia.br'): string {
  const url = new URL('/connect', apiUrl);
  url.hash = `invite=${encodeURIComponent(JSON.stringify(invitation))}`;
  return url.href;
}

/** A probe of the solo panel origin may take at most this long before falling back to the hosted link. */
const SOLO_PROBE_TIMEOUT_MS = 1500;

/** The one /api/security/info field that identifies whose panel answered; extra fields are ignored. */
type FrontInfo = { bridgeId?: unknown };

/**
 * A --solo bridge serves its panel on its own front origin (persisted in the
 * pointer as soloOrigin), so its invitation links belong there, not on the
 * hosted one. The origin is still verified to name THIS bridge: a stale or
 * wrong pointer must never hand the invitation to a different bridge's panel.
 * Null keeps the hosted flow (hosted pointers, --local bridges, a front that
 * no longer answers with this bridge's identity).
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

/** The base an invitation link is printed on: the solo panel origin when it verifies, else the configured API origin. */
export async function invitationOrigin(soloOrigin: string | undefined, bridgeId: string | undefined,
  apiUrl: string | undefined, fetchImpl: typeof fetch = fetch): Promise<string> {
  return (await soloPanelOrigin(soloOrigin, bridgeId, fetchImpl)) ?? apiUrl ?? 'https://ftown.ia.br';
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
      if (accountManaged(current.ownerId)) throw new SecurityCliRefusal(ACCOUNT_MANAGED_INVITE_MESSAGE);
      const invite = await send(current, 'security_invite', { label: String(options.label) }) as unknown as BridgeInvitation;
      print(invitationLink(invite, await invitationOrigin(current.soloOrigin, current.bridgeId, current.apiUrl, fetchImpl)));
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
