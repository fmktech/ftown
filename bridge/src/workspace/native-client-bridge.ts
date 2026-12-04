import { networkInterfaces } from 'node:os';
import type { LocalApiServer } from '../local-api-server.js';
import { sanitizeMessageText } from '../mail-delivery.js';
import { privateHost } from '../peer-lan-address.js';
import type { BridgePolicyStore } from '../security/bridge/policy.js';
import type { SessionController } from '../session-controller.js';
import type { SessionStore } from '../session-store.js';
import type { TerminalManager } from '../terminal-manager.js';
import { put, readWorkspace, transaction } from './authority.js';
import { DEFAULT_NATIVE_CLIENT_PORT, NATIVE_SCREEN_PAGE, NATIVE_SESSION_PAGE, NativeRequestRefusal, startNativeClientListener } from './native-client-protocol.js';

function bindHost(signedHost?: string): string {
  const interfaces = Object.values(networkInterfaces()).flatMap(items => items ?? []);
  if (signedHost && privateHost(signedHost) && (signedHost === '127.0.0.1' || signedHost === '::1'
    || interfaces.some(item => item.address === signedHost))) return signedHost;
  const usable = interfaces.filter(item => !item.internal && privateHost(item.address));
  return usable.find(item => item.family === 'IPv4')?.address ?? usable[0]?.address ?? '127.0.0.1';
}

/** The native TLS proof can authorize these local session operations through the existing workspace policy. */
export async function startWorkspaceNativeControl(options: {
  dataDir: string;
  bridgeId: string;
  bridgeEndpointId: string;
  ready: () => boolean;
  policy: Pick<BridgePolicyStore, 'principal' | 'revalidate'>;
  sessionController: Pick<SessionController, 'list' | 'get'>;
  store: Pick<SessionStore, 'loadTerminalLog'>;
  terminalManager: Pick<TerminalManager, 'has' | 'getScreen'>;
  localApiServer: Pick<LocalApiServer, 'acceptSessionMail'>;
  port?: number;
}): Promise<{ host: string; port: number; close(): Promise<void> }> {
  const signed = readWorkspace(options.dataDir)?.members.find(member => member.id === options.bridgeEndpointId && member.role === 'bridge');
  const host = bindHost(signed?.lan?.host);
  const listener = await startNativeClientListener({
    dataDir: options.dataDir, bridgeEndpointId: options.bridgeEndpointId, host, port: options.port ?? DEFAULT_NATIVE_CLIENT_PORT,
    async dispatch(member, operation) {
      const permission = operation.operation === 'message' ? 'control' : 'read';
      const principal = await options.policy.principal(member.id, {
        transport: 'local-http', channel: 'direct:native-client', bridgeId: options.bridgeId, pairId: null, authenticatedEndpointId: member.id,
      });
      if (principal.endpoint.publicKey !== member.endpoint.publicKey || principal.endpoint.ownerId !== member.endpoint.ownerId) {
        throw new NativeRequestRefusal('bridge_unavailable');
      }
      const revalidate = async () => {
        await options.policy.revalidate(principal, permission);
        if (!options.ready()) throw new NativeRequestRefusal('bridge_unavailable');
      };
      await revalidate();

      if (operation.operation === 'sessions') {
        const rows = (await options.sessionController.list()).filter(session => session.bridgeId === options.bridgeId);
        const offset = operation.offset ?? 0;
        return { operation: 'sessions', totalSessions: rows.length, offset, sessions: rows.slice(offset, offset + NATIVE_SESSION_PAGE)
          .map(({ id, name, status }) => ({ id, name: name.slice(0, 200), status })) };
      }

      const session = await options.sessionController.get(operation.sessionId);
      if (!session || session.id !== operation.sessionId || session.bridgeId !== options.bridgeId) throw new NativeRequestRefusal('session_unavailable');
      if (operation.operation === 'screen') {
        const offset = operation.offset ?? 0;
        let lines: string[], totalLines: number;
        if (options.terminalManager.has(session.id)) {
          ({ lines, totalLines } = options.terminalManager.getScreen(session.id, offset, NATIVE_SCREEN_PAGE));
        } else {
          const log = await options.store.loadTerminalLog(session.id);
          const rows = log ? log.split('\n') : [];
          lines = rows.slice(offset, offset + NATIVE_SCREEN_PAGE);
          totalLines = rows.length;
        }
        return { operation: 'screen', lines: lines.map(line => line.length > 400 ? line.slice(0, 399) + '…' : line), totalLines, offset };
      }

      if (session.status !== 'running') throw new NativeRequestRefusal('session_unavailable');
      await revalidate();
      const result = await options.localApiServer.acceptSessionMail(session, {
        type: 'message', from: member.id, fromName: sanitizeMessageText(member.label) || 'FTown client', body: operation.text,
      });
      if (!result.ok) throw new NativeRequestRefusal('mail_unavailable');
      return { operation: 'message', queued: true, messageId: result.id };
    },
  });
  try {
    transaction(options.dataDir, db => put(db, 'nativeControlAddress', { endpointId: options.bridgeEndpointId, host, port: listener.port }));
  } catch (error) { await listener.close(); throw error; }
  return { host, ...listener };
}
