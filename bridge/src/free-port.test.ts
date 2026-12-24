// Ports for tests.
import { randomInt } from 'node:crypto';
import { createServer, type Server } from 'node:net';

export async function listen(server: Server, port: number, host: string, ipv6Only = false): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ipv6Only }, () => { server.off('error', reject); resolve(); });
  });
  return (server.address() as { port: number }).port;
}
async function canListen(port: number, host: string): Promise<boolean> {
  const server = createServer();
  try { await listen(server, port, host, host.includes(':')); } catch { return false; }
  await new Promise<void>(resolve => { server.close(() => resolve()); });
  return true;
}
export const hasIPv6 = await canListen(0, '::1');
/**
 * 128 ports that only this process uses among parallel test processes: it holds the first one as long as it lives. They lie below the
 * ephemeral ranges of Linux and macOS, so no outgoing connection and no listen(0) of another process takes one either.
 */
const BLOCK = 128;
const claim = createServer(socket => { socket.destroy(); }).unref();
const block = await (async () => {
  for (;;) {
    const first = 20_000 + randomInt(0, 99) * BLOCK;
    try { await listen(claim, first, '127.0.0.1'); return first; } catch { /* another process has it */ }
  }
})();
let given = 0;
/**
 * A port that nothing listens on, to bind or to be refused by. Do not take one from listen(0) and close it: the system may give it to a
 * server of another test at once, which then gets this test's requests.
 */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = block + 1 + given++ % (BLOCK - 1);
    if (await canListen(port, '127.0.0.1') && (!hasIPv6 || await canListen(port, '::1'))) return port;
  }
}
