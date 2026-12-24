import { createServer } from 'node:https';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { LoopbackPeerServer } from '../direct-transport/loopback-server.js';
import { privateHost } from '../peer-lan-address.js';
import { workspaceGatewayOrigin } from './browser-invitation.js';
import type { WorkspaceRuntime } from './runtime.js';

const packetPaths = new Set(['/api/security/events', '/api/security/envelope']);
const enrollmentPath = '/api/workspace/browser';
const maxBody = 600_000;

/** Only these three encrypted browser operations and an authenticated terminal socket leave loopback. */
export async function startWorkspaceBrowserGateway(workspace: WorkspaceRuntime, localPort: number, terminal: LoopbackPeerServer,
  env: NodeJS.ProcessEnv = process.env): Promise<{ port: number; close(): void } | undefined> {
  const origin = env.FTOWN_WORKSPACE_BROWSER_ORIGIN;
  const bind = env.FTOWN_WORKSPACE_BROWSER_BIND;
  const certPath = env.FTOWN_WORKSPACE_BROWSER_CERT;
  const keyPath = env.FTOWN_WORKSPACE_BROWSER_KEY;
  if (!origin && !bind && !certPath && !keyPath) return;
  if (!origin || !bind || !privateHost(bind) || !certPath || !keyPath || workspace.snapshot.policy !== 'standard') {
    throw new Error('The browser gateway requires a standard workspace, private bind IP, HTTPS origin, certificate and key.');
  }
  const address = new URL(workspaceGatewayOrigin(origin));
  const uiOrigin = workspace.browserAccess.origin;
  const sockets = new Set<Duplex>();

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== address.host || req.headers.origin !== uiOrigin || !privateHost(req.socket.remoteAddress ?? '')) {
      res.writeHead(403).end(); return;
    }
    const path = req.url ?? '';
    if (path !== enrollmentPath && !packetPaths.has(path)) { res.writeHead(404).end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', uiOrigin);
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] === 'POST') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.writeHead(204).end(); return;
    }
    if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0] !== 'application/json') {
      res.writeHead(400).end(); return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBody) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (packetPaths.has(path)) {
      const packet = JSON.parse(bytes.toString('utf8'));
      if (packet?.type !== 'ftown_encrypted' || typeof packet.senderId !== 'string' ||
        workspace.approvedEndpoint(packet.senderId)?.endpoint.kind !== 'browser' ||
        !workspace.snapshot.members.some(m => m.role === 'browser' && m.id === packet.senderId)) {
        res.writeHead(403).end(); return;
      }
    }
    // No incoming cookies, credentials, Host, forwarding headers, URL query or arbitrary path propagate.
    const upstream = request({ hostname: '127.0.0.1', port: localPort, method: 'POST', path,
      headers: { origin: uiOrigin, 'content-type': 'application/json', 'content-length': bytes.length } }, reply => {
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(reply.statusCode ?? 503);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
    res.once('close', () => upstream.destroy());
    upstream.end(bytes);
  }

  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const server = createServer({ cert, key, minVersion: 'TLSv1.3', requestTimeout: 10_000, headersTimeout: 8_000,
    handshakeTimeout: 5_000, maxHeaderSize: 8192 }, (req, res) => {
    void dispatch(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
  });
  server.maxConnections = 64;
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    const match = /^\/ws\?pairId=([a-zA-Z0-9_-]{1,128})$/.exec(req.url ?? '');
    if (!match || req.headers.host !== address.host || req.headers.origin !== uiOrigin ||
      !privateHost(req.socket.remoteAddress ?? '')) { socket.destroy(); return; }
    terminal.acceptWorkspaceBrowser(req, socket, head, match[1]);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(address.port || 443), bind, () => { server.off('error', reject); resolve(); });
  });
  return { port: (server.address() as AddressInfo).port, close() { server.close(); for (const socket of sockets) socket.destroy(); } };
}
