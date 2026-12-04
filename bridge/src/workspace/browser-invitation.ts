import type { EndpointPublic } from '../security/protocol.js';

export interface WorkspaceBrowserPeer {
  workspaceId: string;
  bridgeId: string;
  endpoint: EndpointPublic;
  port: number;
  gatewayOrigin?: string;
}
export interface WorkspaceBrowserInvitation extends WorkspaceBrowserPeer {
  version: 1;
  inviteId: string;
  secret: string;
  expiresAt: number;
  origin: string;
}
export interface WorkspaceBrowserDirectory {
  generation: number;
  revision: number;
  head: string;
  expiresAt: number;
  // Repeated workspace and endpoint metadata are omitted to keep a full roster within one envelope.
  peers: [bridgeId: string, endpointId: string, publicKey: string, gatewayOrigin?: string][];
}
export type WorkspaceBrowserView = Pick<WorkspaceBrowserDirectory, 'generation' | 'revision' | 'head'>;
export function coversWorkspaceBrowserView(current: WorkspaceBrowserView, previous: WorkspaceBrowserView): boolean {
  return current.generation > previous.generation || (current.generation === previous.generation
    && (current.revision > previous.revision || (current.revision === previous.revision && current.head === previous.head)));
}
export interface WorkspaceBrowserBookmark {
  workspaceId: string;
  endpointId: string;
  gatewayOrigin: string;
}
interface BrowserInviteSource {
  workspaceId: string;
  writer: { bridgeId?: string; endpoint: EndpointPublic };
  inviteId: string;
  secret: string;
  expiresAt: number;
  role: string;
  policy: string;
  origin?: string;
}

export function validBrowserOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'));
  } catch { return false; }
}

export function workspaceGatewayOrigin(value: string): string {
  if (!isWorkspaceGatewayOrigin(value)) throw new Error('Enter the canonical HTTPS origin of the workspace browser gateway.');
  return value;
}
export function isWorkspaceGatewayOrigin(value: string): boolean {
  return typeof value === 'string' && value.length <= 280 && value.startsWith('https://') && validBrowserOrigin(value);
}

export function workspaceBrowserBookmarkLink(origin: string, bookmark: WorkspaceBrowserBookmark): string {
  if (!isWorkspaceGatewayOrigin(origin)) throw new Error('Use the enrolled dashboard HTTPS origin.');
  workspaceGatewayOrigin(bookmark.gatewayOrigin);
  const encoded = btoa(JSON.stringify(bookmark)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return origin + '/workspace/connect#gateway=' + encoded;
}

export function parseWorkspaceBrowserBookmark(hash: string): WorkspaceBrowserBookmark {
  const invalid = () => new Error('Invalid workspace gateway bookmark.');
  const encoded = /^#gateway=([A-Za-z0-9_-]{1,1024})$/.exec(hash)?.[1];
  if (!encoded) throw invalid();
  let value: WorkspaceBrowserBookmark | null;
  try { value = JSON.parse(atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))); } catch { throw invalid(); }
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value.workspaceId) || !/^[A-Za-z0-9_-]{43}$/.test(value.endpointId)
    || !isWorkspaceGatewayOrigin(value.gatewayOrigin)) throw invalid();
  return { workspaceId: value.workspaceId, endpointId: value.endpointId, gatewayOrigin: value.gatewayOrigin };
}
export function workspaceBrowserLink(origin: string, port: number, invite: BrowserInviteSource, gatewayOrigin?: string): string {
  if (!validBrowserOrigin(origin) || origin !== invite.origin || invite.role !== 'browser' || invite.policy !== 'standard'
    || !invite.writer.bridgeId || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid standard browser invitation');
  const payload: WorkspaceBrowserInvitation = { version: 1, workspaceId: invite.workspaceId, bridgeId: invite.writer.bridgeId,
    endpoint: invite.writer.endpoint, port, inviteId: invite.inviteId, secret: invite.secret, expiresAt: invite.expiresAt, origin,
    ...(gatewayOrigin === undefined ? {} : { gatewayOrigin: workspaceGatewayOrigin(gatewayOrigin) }) };
  // URL fragments stay on the device. The writer endpoint is the authenticated target for the secret.
  const encoded = btoa(JSON.stringify(payload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return origin + '/workspace/connect#invite=' + encoded;
}

export function parseWorkspaceBrowserLink(hash: string, origin: string): WorkspaceBrowserInvitation {
  const fail = (): never => { throw new Error('Invalid or expired workspace invitation. Ask the enrollment bridge for a new link.'); };
  const encoded = /^#invite=([A-Za-z0-9_-]{1,4096})$/.exec(hash)?.[1];
  if (!encoded) return fail();
  let value: WorkspaceBrowserInvitation;
  try { value = JSON.parse(atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))); } catch { return fail(); }
  if (!value || value.version !== 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
    || !validBrowserOrigin(origin) || value.origin !== origin || !/^[a-zA-Z0-9_-]{43}$/.test(value.workspaceId)
    || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value.inviteId) || !/^[A-Za-z0-9_-]{43}$/.test(value.secret)
    || !/^[A-Za-z0-9_-]{1,200}$/.test(value.bridgeId) || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now()
    || value.endpoint?.ownerId !== value.workspaceId || value.endpoint.kind !== 'bridge') return fail();
  if (value.gatewayOrigin !== undefined) workspaceGatewayOrigin(value.gatewayOrigin);
  return value;
}
