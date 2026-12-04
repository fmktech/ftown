import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { nativeClientPage, nativeClientScript, nativeClientStyles } from './native-client-assets.js';
import { nativeOperation, type NativeOperation, type NativeResult } from './native-client-protocol.js';

const HOST = '127.0.0.1';
const BOOTSTRAP_MS = 5 * 60_000;
const SESSION_MS = 8 * 60 * 60_000;
const MAX_BODY = 12 * 1024;

export type NativeDashboardResult = NativeResult & { leaseExpiresAt: number; bridgeLabel: string };

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function validToken(request: IncomingMessage, token: string): boolean {
  const received = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
  return !!received && timingSafeEqual(Buffer.from(received), Buffer.from(token));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const length = request.headers['content-length'];
  if (!length || !/^\d{1,5}$/.test(length) || Number(length) > MAX_BODY || request.headers['transfer-encoding']) {
    throw new Error('Invalid request size');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Invalid request size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Local OS-account access is represented by a short-lived, one-use URL shown only in the launching terminal. */
export async function startNativeDashboard(control: (operation: NativeOperation) => Promise<NativeDashboardResult>): Promise<{
  url: string; close(): Promise<void>;
}> {
  const bootstrap = randomBytes(32).toString('base64url');
  let bootstrapUsed = false;
  const createdAt = performance.now();
  const authorization = randomBytes(32).toString('base64url');
  let unlockedAt: number | undefined;
  let inFlight = false;
  let origin: string | undefined;
  let authority: string | undefined;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!authority || request.headers.host !== authority || request.socket.remoteAddress !== HOST) {
      json(response, 403, { error: 'Invalid dashboard host' });
      return;
    }
    if (request.method === 'GET') {
      const asset = request.url === '/' ? ['text/html', nativeClientPage]
        : request.url === '/client.js' ? ['text/javascript', nativeClientScript]
        : request.url === '/client.css' ? ['text/css', nativeClientStyles] : undefined;
      if (!asset) { json(response, 404, { error: 'Unknown dashboard page' }); return; }
      response.writeHead(200, { 'Content-Type': `${asset[0]}; charset=utf-8` });
      response.end(asset[1]);
      return;
    }
    if (request.method !== 'POST' || (request.url !== '/unlock' && request.url !== '/control')) {
      json(response, 404, { error: 'Unknown dashboard operation' });
      return;
    }
    if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
      json(response, 403, { error: 'Invalid dashboard origin' });
      return;
    }
    if (request.url === '/unlock') {
      if (bootstrapUsed || performance.now() - createdAt >= BOOTSTRAP_MS || !validToken(request, bootstrap)) {
        json(response, 401, { error: 'Dashboard link expired. Run ftown client dashboard again.' });
        return;
      }
      // Consume synchronously, so concurrent requests cannot both activate the URL.
      bootstrapUsed = true;
      unlockedAt = performance.now();
      json(response, 200, { authorization });
      return;
    }
    if (unlockedAt === undefined || performance.now() - unlockedAt >= SESSION_MS || !validToken(request, authorization)) {
      json(response, 401, { error: 'Dashboard locked. Run ftown client dashboard again.' });
      return;
    }
    if (inFlight) { json(response, 429, { error: 'One dashboard request is already running' }); return; }
    inFlight = true;
    try {
      const operation = nativeOperation.safeParse(await readBody(request));
      if (!operation.success) { json(response, 400, { error: 'Invalid dashboard operation' }); return; }
      try { json(response, 200, await control(operation.data)); }
      catch (error) { json(response, 502, { error: error instanceof Error ? error.message : 'Bridge request failed' }); }
    } finally { inFlight = false; }
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 8192 },
    (request, response) => {
      if (request.method !== 'GET') response.setHeader('Connection', 'close');
      void handle(request, response).catch(() => {
        if (!response.destroyed && !response.headersSent) json(response, 400, { error: 'Invalid dashboard request' });
      });
    });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback dashboard listener unavailable');
  authority = `${HOST}:${address.port}`;
  origin = `http://${authority}`;
  return {
    url: origin + '/#open=' + bootstrap,
    close() {
      return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}
